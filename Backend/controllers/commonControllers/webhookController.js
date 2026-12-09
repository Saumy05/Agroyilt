const crypto = require('crypto');
const mongoose = require('mongoose');
const PaymentWebhookLog = require('../../models/PaymentWebhookLog');
const Booking = require('../../models/Booking');

exports.razorpayWebhook = async (req, res) => {
  const isProd = process.env.NODE_ENV === 'production';
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || (isProd ? null : 'test_secret'); // dev-only fallback
  const signature = req.headers['x-razorpay-signature'];

  // 1. Log incoming raw payload immediately
  const logEntry = new PaymentWebhookLog({
    provider: 'razorpay',
    eventType: req.body.event || 'unknown',
    rawPayload: req.body,
    signatureValid: false,
    processedStatus: 'received'
  });

  try {
    // Razorpay signs the exact bytes it sent, so the signature is checked against the raw body (kept by server.js);
    // re-serialising the parsed JSON is only the fallback and can differ from what was signed.
    const signedPayload = req.rawBody || JSON.stringify(req.body);
    const expectedSignature = crypto
      .createHmac('sha256', secret || 'unset')
      .update(signedPayload)
      .digest('hex');

    // Fail closed: production without a configured secret, or ANY configured secret with a bad signature, is rejected.
    const mustVerify = isProd || !!process.env.RAZORPAY_WEBHOOK_SECRET;
    const validSignature = !!secret && typeof signature === 'string' && signature.length === expectedSignature.length &&
      crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(signature));
    if (!secret || (mustVerify && !validSignature)) {
      logEntry.errorDetails = secret ? 'Invalid signature' : 'Webhook secret not configured';
      await logEntry.save();
      return res.status(400).send('Invalid signature');
    }
    
    logEntry.signatureValid = true;

    // 3. Extract data and enforce Idempotency
    const event = req.body.event;

    // ── UPI QR payments (the admin QR shown for worker / vendor jobs) ──
    // Razorpay confirms the payment itself: no one types a reference. `qr_code.credited` is the QR event; some accounts
    // also send `payment.captured` for it, so that is accepted too when it belongs to one of our QRs.
    const qrPayment = req.body.payload?.payment?.entity;
    // `payment_link.paid` is the same thing for the payment-link QR we fall back to when the account has no QR Codes feature
    const linkEntity = req.body.payload?.payment_link?.entity;
    const qrCodeId = req.body.payload?.qr_code?.entity?.id || qrPayment?.qr_code_id || linkEntity?.id || null;
    const qrRefId = qrPayment?.notes?.agyRefId || req.body.payload?.qr_code?.entity?.notes?.agyRefId || linkEntity?.notes?.agyRefId || null;
    if (event === 'qr_code.credited' || event === 'payment_link.paid' || (event === 'payment.captured' && (qrCodeId || qrRefId))) {
      try {
        const outcome = await require('../bookingControllers/paymentQrController').handleRazorpayQrPayment({ qrCodeId, refId: qrRefId, payment: qrPayment });
        logEntry.processedStatus = 'processed'; // 'ignored' for a QR we have no booking for is recorded in errorDetails
        logEntry.errorDetails = outcome.note || null;
        await logEntry.save();
        // a payment we could not apply is logged for review; asking Razorpay to retry would not change that
        return res.status(200).send('OK');
      } catch (qrErr) {
        console.error('[Webhook] QR payment failed:', qrErr);
        logEntry.processedStatus = 'failed';
        logEntry.errorDetails = `QR apply failed: ${qrErr.message}`;
        await logEntry.save();
        return res.status(500).send('Retry'); // transient: let Razorpay retry
      }
    }

    if (event !== 'payment.captured') {
      logEntry.processedStatus = 'processed';
      logEntry.errorDetails = 'Ignored event type';
      await logEntry.save();
      return res.status(200).send('OK');
    }

    const paymentEntity = req.body.payload.payment.entity;
    const gatewayTransactionId = paymentEntity.id;

    // Check if this payment is for Registration Fee
    const isRegFee = paymentEntity.notes?.paymentType === 'REGISTRATION_FEE' || paymentEntity.notes?.paymentRecordId;
    if (isRegFee) {
      const RegistrationFeePayment = require('../../models/RegistrationFeePayment');
      const User = require('../../models/User');
      const Vendor = require('../../models/Vendor');
      const Worker = require('../../models/Worker');
      const referralService = require('../../services/referralService');

      let paymentRecord = null;
      if (paymentEntity.notes?.paymentRecordId) {
        paymentRecord = await RegistrationFeePayment.findById(paymentEntity.notes.paymentRecordId);
      }
      if (!paymentRecord && paymentEntity.order_id) {
        paymentRecord = await RegistrationFeePayment.findOne({ gatewayOrderId: paymentEntity.order_id });
      }

      // a Team Leader paying an offline member's fee: same single-shot path as the leader's verify call
      if (paymentRecord && paymentRecord.paidByWorkerId) {
        await require('../../services/offlineMemberFeeService').markPaid(paymentRecord._id, { gatewayPaymentId: gatewayTransactionId });
        logEntry.processedStatus = 'processed';
        await logEntry.save();
        return res.status(200).send('OK');
      }

      if (paymentRecord) {
        if (paymentRecord.status !== 'PAID') {
          paymentRecord.status = 'PAID';
          paymentRecord.gatewayPaymentId = gatewayTransactionId;
          paymentRecord.paidAt = new Date();
          await paymentRecord.save();

          const getModel = (r) => (r === 'USER' ? User : r === 'VENDOR' ? Vendor : Worker);
          const Model = getModel(paymentRecord.role);
          const account = await Model.findById(paymentRecord.accountId);
          if (account) {
            account.registrationFeeStatus = 'PAID';
            account.registrationFeeAmount = paymentRecord.amount;
            account.registrationFeeVersion = paymentRecord.feeVersion;
            account.registrationFeePaymentId = paymentRecord._id;
            await account.save();
          }
        }

        // Trigger referral qualification (idempotent, concurrency-safe)
        await referralService.qualifyAndRewardReferral({
          referredUserId: paymentRecord.accountId,
          event: 'REGISTRATION_FEE_PAYMENT',
          paymentId: paymentRecord._id,
          gatewayPaymentId: gatewayTransactionId,
          paymentRecord
        });

        logEntry.processedStatus = 'processed';
        await logEntry.save();
        return res.status(200).send('OK');
      }
    }

    // ── A field admin paying the registration-fee cash they hold ──
    if (paymentEntity.order_id) {
      const cashOutcome = await require('../../services/fieldCashDepositService').handleCapturedPayment({
        orderId: paymentEntity.order_id, paymentId: gatewayTransactionId, amountPaise: Number(paymentEntity.amount) || 0
      });
      if (cashOutcome.handled) {
        logEntry.processedStatus = 'processed';
        if (cashOutcome.note) logEntry.errorDetails = cashOutcome.note;
        await logEntry.save();
        return res.status(200).send('OK');
      }
    }

    // ── Independent-worker bookings / extensions: same single-shot path as POST .../verify-payment ──
    // (covers the app dying after the farmer paid; whichever of verify / webhook arrives first wins)
    if (paymentEntity.order_id) {
      const workerOutcome = await require('../../services/workerPaymentWebhook').handleCapturedPayment({
        orderId: paymentEntity.order_id, paymentId: gatewayTransactionId, amountPaise: Number(paymentEntity.amount) || 0, notes: paymentEntity.notes
      });
      if (workerOutcome.handled) {
        logEntry.processedStatus = workerOutcome.retry ? 'failed' : 'processed';
        if (workerOutcome.note) logEntry.errorDetails = workerOutcome.note;
        await logEntry.save();
        return res.status(workerOutcome.retry ? 500 : 200).send(workerOutcome.retry ? 'Retry' : 'OK');
      }
    }

    const bookingId = paymentEntity.notes?.bookingId; 
    
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      logEntry.processedStatus = 'failed';
      logEntry.errorDetails = 'No (valid) bookingId or registration fee details in payment notes';
      await logEntry.save();
      return res.status(200).send('OK'); // Return 200 so RP stops retrying
    }

    // ── Mark the booking paid through the SAME idempotent path as POST /payments/verify ──
    // (covers the app crashing after paying; whichever of verify/webhook arrives first wins)
    let bookingApplied = false;
    try {
      const { applyClaimedPayment } = require('../../services/bookingSettlementService');
      const Transaction = require('../../models/Transaction');
      if (mongoose.Types.ObjectId.isValid(bookingId)) {
        const claimed = await Booking.findOneAndUpdate(
          { _id: bookingId, processedPaymentIds: { $ne: gatewayTransactionId } },
          { $push: { processedPaymentIds: gatewayTransactionId } },
          { new: true }
        );
        if (claimed) {
          bookingApplied = true;
          const amountRupees = Math.round(Number(paymentEntity.amount) || 0) / 100;
          const { booking: paidBooking } = await applyClaimedPayment(claimed._id, gatewayTransactionId, {
            amount: amountRupees, method: 'razorpay', paymentRef: gatewayTransactionId, io: req.app.get('io')
          });
          await Transaction.create({
            userId: paidBooking.userId, bookingId: paidBooking._id, amount: amountRupees, type: 'payment',
            paymentMethod: 'razorpay', status: 'completed',
            description: `Online payment for booking ${paidBooking.bookingNumber} (gateway webhook)`,
            referenceId: gatewayTransactionId
          });
        }
      }
    } catch (applyErr) {
      console.error('[Webhook] Failed to apply booking payment:', applyErr);
      logEntry.processedStatus = 'failed';
      logEntry.errorDetails = `apply failed: ${applyErr.message}`;
      await logEntry.save();
      return res.status(500).send('Internal Server Error'); // let Razorpay retry
    }

    // The booking payment (and the vendor's earning, through the bill) is settled by applyClaimedPayment above.
    // Nothing else is credited here: the vendor's money lives in vendor.wallet and is only ever moved by the booking settlement.
    const exists = await Booking.exists({ _id: bookingId });
    logEntry.processedStatus = exists ? (bookingApplied ? 'processed' : 'ignored_duplicate') : 'failed';
    if (!exists) logEntry.errorDetails = 'Booking not found';
    await logEntry.save();
    return res.status(200).send('OK');
  } catch (error) {
    console.error('Webhook error:', error);
    logEntry.processedStatus = 'failed';
    logEntry.errorDetails = error.message;
    await logEntry.save();
    return res.status(500).send('Internal Server Error');
  }
};
