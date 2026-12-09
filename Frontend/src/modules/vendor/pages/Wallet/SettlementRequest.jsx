import React, { useState, useEffect, useLayoutEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { FiArrowLeft, FiCheckCircle } from 'react-icons/fi';
import { vendorTheme as themeColors } from '../../../../theme';
import Header from '../../components/layout/Header';
import BottomNav from '../../components/layout/BottomNav';
import vendorWalletService from '../../../../services/vendorWalletService';
import { toastManager } from '../../../../utils/toastManager';
import { waitForServerPayment } from '../../../../utils/paymentRecovery';

const SettlementRequest = () => {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [wallet, setWallet] = useState({ amountDue: 0 });
  const [amount, setAmount] = useState('');

  useLayoutEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById('root');
    const bgStyle = themeColors.backgroundGradient;

    if (html) html.style.background = bgStyle;
    if (body) body.style.background = bgStyle;
    if (root) root.style.background = bgStyle;

    return () => {
      if (html) html.style.background = '';
      if (body) body.style.background = '';
      if (root) root.style.background = '';
    };
  }, []);

  useEffect(() => {
    loadWallet();
    loadRazorpayScript();
  }, []);

  const netOwed = Math.max(0, Number(wallet.netOwed ?? (Number(wallet.dues || 0) - Number(wallet.earnings || 0))) || 0);

  const loadWallet = async () => {
    try {
      setLoading(true);
      const res = await vendorWalletService.getWallet();
      if (res.success) {
        setWallet(res.data);
        // what they really owe is the cash held less what the platform owes them; that is the amount to pay
        const net = Math.max(0, Number(res.data.netOwed ?? (Number(res.data.dues || 0) - Number(res.data.earnings || 0))) || 0);
        setAmount(net > 0 ? String(Math.round(net * 100) / 100) : '');
      }
    } catch (error) {
      toastManager.error('Failed to load wallet');
    } finally {
      setLoading(false);
    }
  };

  const loadRazorpayScript = () => {
    return new Promise((resolve) => {
      if (window.Razorpay) {
        resolve(true);
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.body.appendChild(script);
    });
  };

  const handlePayment = async () => {
    if (!amount || parseFloat(amount) <= 0) {
      toastManager.error('Please enter a valid amount');
      return;
    }

    if (parseFloat(amount) > wallet.amountDue) {
      toastManager.error(`Amount cannot exceed ₹${wallet.amountDue}`);
      return;
    }

    try {
      setSubmitting(true);
      const orderRes = await vendorWalletService.createSettlementOrder(parseFloat(amount));

      if (!orderRes.success) {
        toastManager.error(orderRes.message || 'Failed to create payment order');
        setSubmitting(false);
        return;
      }

      const { orderId, amount: orderAmount, currency, key } = orderRes.data;
      const dueBefore = wallet.amountDue;

      // Razorpay can report "failed"/closed after a UPI app pays (slow UPI callback), while the server already applied the
      // payment (verify call or webhook). Ask the server before showing a failure.
      const settledOnServer = () => waitForServerPayment(async () => {
        const r = await vendorWalletService.getWallet();
        return !!(r?.success && r.data.amountDue < dueBefore);
      });
      const finishIfSettled = async (failMessage) => {
        toastManager.info('Checking payment status...', { id: 'verify' });
        if (await settledOnServer()) {
          toastManager.success('Payment successful!', { id: 'verify' });
          sessionStorage.removeItem('cash_limit_modal_dismissed');
          navigate('/vendor/wallet', { replace: true });
          return;
        }
        toastManager.error(failMessage, { id: 'verify' });
        setSubmitting(false);
      };

      const options = {
        key: key,
        amount: orderAmount * 100, // paise
        currency: currency,
        name: 'Appzeto',
        description: 'Vendor Settlement',
        order_id: orderId,
        handler: async function (response) {
          try {
            toastManager.info('Verifying payment...', { id: 'verify' });
            const verifyRes = await vendorWalletService.verifySettlementPayment({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
              amount: parseFloat(amount)
            });

            if (verifyRes.success) {
              toastManager.success('Payment successful!', { id: 'verify' });
              sessionStorage.removeItem('cash_limit_modal_dismissed');
              navigate('/vendor/wallet', { replace: true });
            } else {
              toastManager.error(verifyRes.message || 'Payment verification failed', { id: 'verify' });
            }
          } catch (err) {
            toastManager.error('Payment verification failed', { id: 'verify' });
          }
        },
        prefill: {
          name: wallet.vendor?.businessName || wallet.vendor?.name || 'Vendor',
        },
        theme: {
          color: themeColors.primary || '#3B82F6'
        },
        modal: {
          ondismiss: () => { finishIfSettled('Payment cancelled'); }
        }
      };

      const rzp = new window.Razorpay(options);
      rzp.on('payment.failed', function (response) {
        finishIfSettled(response.error?.description || 'Payment failed');
      });
      
      rzp.open();
      setSubmitting(false);

    } catch (error) {
      toastManager.error('Failed to initiate payment');
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: themeColors.backgroundGradient }}>
        <div className="w-10 h-10 border-4 border-t-transparent rounded-full animate-spin" style={{ borderColor: `${themeColors.button} transparent ${themeColors.button} ${themeColors.button}` }}></div>
      </div>
    );
  }

  return (
    <div className="min-h-screen pb-24" style={{ background: themeColors.backgroundGradient }}>
      <Header
        title="Pay to Admin"
        showBack={true}
        onBack={() => {
          if (window.history.state && window.history.state.idx > 0) {
            navigate(-1);
          } else {
            navigate('/vendor/wallet', { replace: true });
          }
        }}
      />

      <main className="px-4 py-6">
        {/* Amount Due Banner */}
        <div
          className="rounded-2xl p-5 mb-6"
          style={{
            background: 'linear-gradient(135deg, #DC2626 0%, #B91C1C 100%)',
            boxShadow: '0 8px 24px rgba(220, 38, 38, 0.3)'
          }}
        >
          <p className="text-white/80 text-sm mb-1">You owe</p>
          <p className="text-3xl font-bold text-white">₹{netOwed.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
          <p className="text-white/80 text-xs mt-1">
            ₹{Number(wallet.dues || wallet.amountDue || 0).toLocaleString('en-IN')} cash held − ₹{Number(wallet.earnings || 0).toLocaleString('en-IN')} earned
          </p>
          {netOwed <= 0 && (
            <p className="text-white text-xs font-semibold mt-2">Your earnings already cover the cash you hold. Nothing to pay.</p>
          )}
        </div>

        {/* Settlement Form */}
        <div className="bg-white rounded-2xl p-5 shadow-lg space-y-5">
          {/* Amount */}
          <div>
            <label className="block text-sm font-semibold text-gray-700 mb-2">
              Settlement Amount *
            </label>
            <div className="relative">
              <span className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-500 font-bold">₹</span>
              <input
                type="number"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="w-full pl-10 pr-4 py-3 bg-gray-50 rounded-xl border-2 border-gray-100 focus:border-blue-400 focus:outline-none"
                placeholder="Enter amount"
                max={wallet.amountDue}
              />
            </div>
            <p className="text-xs text-gray-500 mt-1">Suggested: ₹{netOwed.toLocaleString('en-IN')} (what you owe). Max: ₹{wallet.amountDue?.toLocaleString()}</p>
          </div>
        </div>

        {/* Submit Button */}
        <button
          onClick={handlePayment}
          disabled={submitting || !amount || parseFloat(amount) <= 0 || parseFloat(amount) > wallet.amountDue}
          className="w-full mt-6 py-4 rounded-xl font-bold text-white flex items-center justify-center gap-2 transition-all active:scale-95 disabled:opacity-50"
          style={{
            background: '#3399cc', // Razorpay color
            boxShadow: `0 4px 12px rgba(51, 153, 204, 0.4)`,
          }}
        >
          {submitting ? (
            <>
              <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
              Processing...
            </>
          ) : (
            <>
              <FiCheckCircle className="w-5 h-5" />
              Pay via Razorpay
            </>
          )}
        </button>

        {/* Info */}
        <p className="text-center text-xs text-gray-500 mt-4">
          Your balance will be updated instantly upon successful payment.
        </p>
      </main>

      <BottomNav />
    </div>
  );
};

export default SettlementRequest;
