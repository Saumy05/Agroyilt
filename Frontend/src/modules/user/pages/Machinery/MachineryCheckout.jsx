import React, { useState, useEffect } from 'react';
import { useBrand } from '../../../../context/BrandContext';
import { useLocation, useNavigate } from 'react-router-dom';
import { 
  FiMapPin, FiTruck, FiCalendar, FiClock, 
  FiCheckCircle, FiShield, FiCreditCard, FiArrowLeft, 
  FiDollarSign, FiTool, FiCheck, FiFileText, FiLock, FiTag
} from 'react-icons/fi';
import { motion } from 'framer-motion';
import { toastManager } from '../../../../utils/toastManager';
import { bookingService } from '../../../../services/bookingService';
import { waitForServerPayment } from '../../../../utils/paymentRecovery';
import { paymentService } from '../../../../services/paymentService';
import { configService } from '../../../../services/configService';
import authStorage from '../../../../utils/authStorage';
import { userAuthService } from '../../../../services/authService';
import SavedAddressChooser from '../../components/common/SavedAddressChooser';
import { MAX_SAVED_ADDRESSES, usableAddresses, pickDefaultAddress, addressKey, toBookingAddress, withNewDefault } from '../../../../utils/savedAddresses';
import AddressSelectionModal from '../Checkout/components/AddressSelectionModal';
import usePaymentMethods from '../../../../hooks/usePaymentMethods';
import { walletService } from '../../../../services/walletService';
import { estimateDistanceBill } from '../../../../utils/distanceFare';
import { formatAppDateTime } from '../../../../utils/rentalReturn';
import CouponInput from '../../components/common/CouponInput';

const loadRazorpay = () => {
    return new Promise((resolve) => {
        if (window.Razorpay) return resolve(true);
        const script = document.createElement('script');
        script.src = 'https://checkout.razorpay.com/v1/checkout.js';
        script.onload = () => resolve(true);
        script.onerror = () => resolve(false);
        document.body.appendChild(script);
    });
};

const MachineryCheckout = () => {
  const { appName } = useBrand();
    const location = useLocation();
    const navigate = useNavigate();

    // Home takes the checkout's slot in history, so back from the confirmation lands on Home
    const goToConfirmation = (bookingId) => {
        navigate('/user', { replace: true });
        navigate(`/user/booking-confirmation/${bookingId}`);
    };
    const { equipment, bookingData } = location.state || {};
    const selectedImplements = bookingData?.selectedImplements || [];

    const [selectedAddress, setSelectedAddress] = useState(null);
    const [houseNumber, setHouseNumber] = useState('');
    // The farmer's saved address is used by default; the map modal only opens when they choose to change it (or have none)
    const [showAddressModal, setShowAddressModal] = useState(false);
    const [allAddresses, setAllAddresses] = useState([]);    // every saved address (kept whole when saving a new one)
    const [savedAddresses, setSavedAddresses] = useState([]); // the ones with coordinates, usable for a booking
    const [selectedKey, setSelectedKey] = useState(null);
    const [choosing, setChoosing] = useState(false);
    const [isCustomAddress, setIsCustomAddress] = useState(false); // a place picked on the map instead of a saved one
    const [saveAsDefault, setSaveAsDefault] = useState(true);
    const addressBookFull = allAddresses.length >= MAX_SAVED_ADDRESSES;
    const [paymentMethod, setPaymentMethod] = useState('cash'); // Defaulting to COD for agriculture
    const [submitting, setSubmitting] = useState(false);
    const [walletBalance, setWalletBalance] = useState(null); // null = not loaded
    const [showPaymentConfirmModal, setShowPaymentConfirmModal] = useState(false);
    const [adminRentalGst, setAdminRentalGst] = useState(null);
    const [adminPlatformFeePct, setAdminPlatformFeePct] = useState(0);
    const [appliedCoupon, setAppliedCoupon] = useState(null);
    const [travel, setTravel] = useState(null); // travel charge for the vendor coming to the chosen address

    useEffect(() => {
        let alive = true;
        userAuthService.getProfile()
            .then(res => {
                if (!alive) return;
                const all = res?.user?.addresses || [];
                const usable = usableAddresses(all); // travel charge and vendor matching need coordinates
                const chosen = pickDefaultAddress(usable);
                setAllAddresses(all);
                setSavedAddresses(usable);
                if (chosen) {
                    setSelectedAddress(toBookingAddress(chosen));
                    setSelectedKey(addressKey(chosen));
                } else {
                    setShowAddressModal(true);
                }
            })
            .catch(() => { if (alive) setShowAddressModal(true); });
        return () => { alive = false; };
    }, []);

    useEffect(() => {
        let isMounted = true;
        const loadSettings = async () => {
            try {
                const res = await configService.getSettings();
                if (isMounted && res?.success && res?.settings) {
                    if (typeof res.settings.rentalGstPercentage === 'number') {
                        setAdminRentalGst(res.settings.rentalGstPercentage);
                    }
                    setAdminPlatformFeePct(Number(res.settings.machineryPlatformFeePercentage) || 0);
                }
            } catch (e) {
                console.error('Failed to load dynamic settings in MachineryCheckout:', e);
            }
        };
        loadSettings();
        return () => { isMounted = false; };
    }, []);

    // Cash / online can be switched off per area by the admin (the server enforces it; this only hides the option)
    const allowed = usePaymentMethods('machinery', selectedAddress);
    useEffect(() => {
        walletService.getBalance()
            .then(r => setWalletBalance(Number(r?.data?.balance) || 0))
            .catch(() => setWalletBalance(null));
    }, []);
    useEffect(() => {
        if (!allowed.loaded) return;
        if (paymentMethod === 'wallet' && !allowed.wallet) setPaymentMethod(allowed.online ? 'online' : 'cash');
        else if (paymentMethod === 'cash' && !allowed.cash && allowed.online) setPaymentMethod('online');
        else if (paymentMethod === 'online' && !allowed.online && allowed.cash) setPaymentMethod('cash');
    }, [allowed.loaded, allowed.cash, allowed.online, allowed.wallet, paymentMethod]);

    // Travel charge (set by the admin): previewed once an address is picked. The booking recomputes it on the server.
    const travelVendorId = equipment?.vendorId?._id || equipment?.vendorId;
    const travelEquipmentId = equipment?._id || equipment?.id;
    useEffect(() => {
        const lat = selectedAddress?.lat;
        const lng = selectedAddress?.lng;
        if (!(lat && lng) || !(travelVendorId || travelEquipmentId)) { setTravel(null); return undefined; }
        let alive = true;
        bookingService.getTravelEstimate({ vendorId: travelVendorId, equipmentId: travelEquipmentId, lat, lng })
            .then(res => { if (alive) setTravel(res?.travel?.applies ? res.travel : null); })
            .catch(() => { if (alive) setTravel(null); });
        return () => { alive = false; };
    }, [selectedAddress?.lat, selectedAddress?.lng, travelVendorId, travelEquipmentId]);

    if (!equipment || !bookingData) {
        return (
            <div className="flex flex-col items-center justify-center min-h-screen p-10 text-center bg-slate-50 font-sans">
                <div className="w-16 h-16 rounded-3xl bg-slate-100 flex items-center justify-center text-slate-400 mb-4">
                  <FiTruck size={36} />
                </div>
                <h2 className="text-lg font-black text-slate-800">No Booking Data Available</h2>
                <p className="text-xs text-slate-400 mt-1 max-w-xs">Please configure your machinery requirements first.</p>
                <button 
                  onClick={() => navigate('/user/rentals')} 
                  className="mt-5 px-6 py-3 bg-emerald-700 text-white rounded-2xl text-xs font-black shadow-md shadow-emerald-700/20 active:scale-95 transition-all"
                >
                  Browse Rentals
                </button>
            </div>
        );
    }

    const { 
        rateType, 
        quantity, 
        units,
        date, 
        slot, 
        startTime, 
        endTime, 
        total: initialTotal, 
        basePrice: initialBasePrice, 
        tax: initialTax, 
        visitingCharges = 0,
        tractorTotal,
        implementTotal,
        gstPercentage: passedGstPercentage,
        platformFee: passedPlatformFee,
        platformFeePercentage: passedPlatformFeePct,
        estimatedKm,
        returnAt
    } = bookingData;
    // Only the rental screen sends a return time; a day-based service (wizard) keeps its start and end time
    const returnAtDate = rateType === 'daily' && returnAt ? new Date(returnAt) : null;
    const isDayRental = Boolean(returnAtDate) && !isNaN(returnAtDate.getTime());

    const activeGstPercentage = typeof passedGstPercentage === 'number'
        ? passedGstPercentage
        : (adminRentalGst !== null ? adminRentalGst : 5);

    const calculatedTractorTotal = (typeof tractorTotal === 'number') 
        ? tractorTotal 
        : (initialBasePrice !== undefined ? initialBasePrice : (initialTotal || 0));

    const calculatedBasePrice = initialBasePrice !== undefined 
        ? initialBasePrice 
        : (calculatedTractorTotal + (implementTotal || 0));

    // The vendor search passes a total that already includes GST (it also passes the tax); the machine detail page passes
    // only the service subtotal. Treat the total as GST-inclusive only in the first case, so GST is never left out.
    const totalIncludesTax = typeof initialTax === 'number';
    const taxableBase = (!totalIncludesTax && typeof initialTotal === 'number' && initialTotal > 0)
        ? initialTotal
        : calculatedBasePrice;

    const calculatedTax = (typeof initialTax === 'number' && initialTax > 0)
        ? initialTax
        : Math.round(taxableBase * (activeGstPercentage / 100));

    // Platform fee (admin: Settings > Vendor Booking Platform Fee), on the service price before GST. A total that came from the
    // vendor search already includes it; otherwise it is added here. The server recomputes it when the booking is made.
    const platformFeePct = typeof passedPlatformFeePct === 'number' ? passedPlatformFeePct : adminPlatformFeePct;
    const platformFee = typeof passedPlatformFee === 'number'
        ? passedPlatformFee
        : Math.round(taxableBase * platformFeePct) / 100;
    const totalIncludesFee = typeof passedPlatformFee === 'number';

    const calculatedTotal = (totalIncludesTax && typeof initialTotal === 'number' && initialTotal > 0)
        ? initialTotal + (totalIncludesFee ? 0 : platformFee)
        : (taxableBase + calculatedTax + (visitingCharges || 0) + platformFee);

    const travelCharge = Number(travel?.total) || 0;
    const couponDiscount = appliedCoupon ? (() => {
        const base = calculatedBasePrice || taxableBase || calculatedTotal || 0;
        if (appliedCoupon.minOrderAmount > 0 && base < appliedCoupon.minOrderAmount) return 0;
        if (appliedCoupon.discountType === 'PERCENTAGE') {
            let d = Math.round((base * appliedCoupon.discountValue) / 100);
            if (appliedCoupon.maxDiscountAmount && d > appliedCoupon.maxDiscountAmount) {
                d = appliedCoupon.maxDiscountAmount;
            }
            return d;
        }
        return Math.min(appliedCoupon.discountValue || appliedCoupon.discountAmount || 0, base);
    })() : 0;
    // The vendor's own offer (from the vendor search). Offers and coupons are never combined: the bigger discount
    // applies, exactly as the server decides when the booking is made. GST and the platform fee are on the price after it.
    const vendorOffer = bookingData.vendorOffer || null;
    const offerDiscount = Number(vendorOffer?.discount) || 0;
    const couponWins = couponDiscount > 0 && couponDiscount >= offerDiscount;
    const chosenDiscount = couponWins ? couponDiscount : offerDiscount;
    const discountedBase = Math.max(0, (calculatedBasePrice || 0) - chosenDiscount);
    const shownTax = chosenDiscount > 0 ? Math.round((discountedBase * activeGstPercentage) / 100) : calculatedTax;
    const shownPlatformFee = chosenDiscount > 0 ? Math.round(discountedBase * platformFeePct) / 100 : platformFee;
    const payableTotal = chosenDiscount > 0
        ? Math.max(0, Math.round((discountedBase + shownTax + (visitingCharges || 0) + shownPlatformFee + travelCharge) * 100) / 100)
        : Math.max(0, Math.round((calculatedTotal + travelCharge) * 100) / 100); // what the farmer actually pays
    // Per-km jobs: approx final bill for the farmer's estimated distance (the real bill uses the GPS-measured distance)
    const approxBill = rateType === 'distance_based'
        ? estimateDistanceBill(bookingData.distancePricing, estimatedKm, activeGstPercentage, platformFeePct)
        : null;
    const approxTotal = approxBill ? Math.round((approxBill.total + travelCharge) * 100) / 100 : null;
    // Per-km jobs are billed on the distance driven, so nothing is paid at booking: the farmer pays once the trip ends and the bill is ready
    const payAfterTrip = rateType === 'distance_based';
    const effectivePaymentMethod = payAfterTrip ? 'cash' : paymentMethod;
    const total = payableTotal;
    // The whole amount comes from the wallet (no wallet + online split)
    const walletShort = effectivePaymentMethod === 'wallet' && (walletBalance === null || walletBalance < payableTotal);
    const walletNote = walletBalance === null
        ? 'Balance unavailable'
        : walletBalance < payableTotal ? `Balance ₹${walletBalance.toLocaleString('en-IN')} · not enough` : `Balance ₹${walletBalance.toLocaleString('en-IN')}`;
    const tax = shownTax;
    const basePrice = calculatedBasePrice;

    const formatToDDMMYYYY = (dateStr) => {
        if (!dateStr) return '';
        try {
            const [y, m, d] = dateStr.split('-');
            if (y && m && d) return `${d}/${m}/${y}`;
            return dateStr;
        } catch {
            return dateStr;
        }
    };

    const formatTime12Hour = (time24) => {
        if (!time24) return '';
        try {
            const [h, m] = time24.split(':').map(Number);
            const period = h >= 12 ? 'PM' : 'AM';
            const h12 = h % 12 || 12;
            return `${h12}:${String(m).padStart(2, '0')} ${period}`;
        } catch {
            return time24;
        }
    };

    const formatTimeSlotDisplay = (slotStr, start, end) => {
        // A day-based rental has one pickup time; it is returned at the same time, whole days later
        if (isDayRental && (start || slotStr)) return formatTime12Hour(start || slotStr);
        if (start && end) {
            return `${formatTime12Hour(start)} – ${formatTime12Hour(end)}`;
        }
        if (slotStr && slotStr.includes('-')) {
            const [s, e] = slotStr.split('-').map(t => t.trim());
            return `${formatTime12Hour(s)} – ${formatTime12Hour(e)}`;
        }
        return formatTime12Hour(slotStr || start);
    };

    const finalTractorTotal = calculatedTractorTotal;

    const formatDuration = (qty, type) => {
        const num = Math.round((parseFloat(qty) || 1) * 100) / 100;
        const formatted = Number(num.toFixed(2)).toString();
        if (type === 'distance_based') return 'Per KM (billed on distance driven)';
        if (type === 'hourly') {
            const totalMinutes = Math.round(num * 60);
            const hours = Math.floor(totalMinutes / 60);
            const minutes = totalMinutes % 60;
            let parts = [];
            if (hours > 0) parts.push(`${hours} Hr${hours > 1 ? 's' : ''}`);
            if (minutes > 0) parts.push(`${minutes} Mins`);
            return parts.join(' ') || `${formatted} Hrs`;
        }
        return `${formatted} ${type === 'land_based' ? (num === 1 ? 'Acre' : 'Acres') : type === 'daily' ? (num === 1 ? 'Day' : 'Days') : type}`;
    };

    // Change: pick among the saved addresses first; the map opens only for a new place (or when none are saved)
    const openAddressChange = () => {
        if (savedAddresses.length > 0) setChoosing(true);
        else setShowAddressModal(true);
    };

    const useSavedAddress = (a) => {
        setSelectedAddress(toBookingAddress(a));
        setSelectedKey(addressKey(a));
        setIsCustomAddress(false);
        setChoosing(false);
    };

    const handleConfirmBooking = async () => {
        if (!selectedAddress) {
            toastManager.error('Please select an address first');
            setShowAddressModal(true);
            return;
        }

        if (walletShort) {
            toastManager.error('Not enough wallet balance. Add money or choose another payment method.');
            return;
        }

        try {
            setSubmitting(true);

            if (effectivePaymentMethod === 'online') {
                const isLoaded = await loadRazorpay();
                if (!isLoaded) {
                    toastManager.error('Razorpay SDK failed to load. Please check your internet connection.');
                    setSubmitting(false);
                    return;
                }
            }

            const payload = {
                equipmentId: equipment._id || equipment.id,
                serviceId: equipment.serviceId?._id || equipment.serviceId || equipment._id,
                vendorId: equipment.vendorId?._id || equipment.vendorId || undefined,
                categoryId: equipment.categoryId?._id || equipment.categoryId,
                bookingType: 'scheduled',
                rental_type: rateType,
                estimatedKm: rateType === 'distance_based' && estimatedKm > 0 ? estimatedKm : undefined,
                landSize: rateType === 'land_based' ? quantity : undefined,
                estimatedDuration: ['hourly', 'daily', 'monthly'].includes(rateType) ? quantity : undefined,
                unitsBooked: units || undefined,
                scheduledDate: date,
                scheduledTime: slot,
                timeSlot: { start: startTime || slot, end: endTime || slot, date, time: slot },
                address: {
                    addressLine1: selectedAddress.addressLine1,
                    addressLine2: selectedAddress.addressLine2 || '',
                    city: selectedAddress.city || 'Unknown City',
                    state: selectedAddress.state || 'Unknown State',
                    pincode: selectedAddress.pincode || '000000',
                    lat: selectedAddress.lat,
                    lng: selectedAddress.lng
                },
                // a wallet booking is created as pay-online, so the vendor is alerted only after the wallet is debited
                paymentMethod: effectivePaymentMethod === 'wallet' ? 'online' : effectivePaymentMethod,
                amount: payableTotal,
                basePrice: calculatedBasePrice,
                discount: couponDiscount,
                couponCode: appliedCoupon?.code || undefined,
                tax: shownTax,
                visitingCharges: visitingCharges || 0,
                gstPercentage: activeGstPercentage,
                // Selected implements
                selectedImplements: selectedImplements.map(impl => ({
                    subCategoryId: impl.subCategoryId?._id || impl.subCategoryId,
                    title: impl.subCategoryId?.title || impl.title || 'Unknown Implement',
                    pricing: impl.pricing
                })),
                bookedItems: [
                    {
                        title: equipment.name,
                        price: payAfterTrip ? (approxBill?.fare ?? finalTractorTotal) : finalTractorTotal,
                        quantity: 1,
                        description: rateType === 'distance_based' ? 'Per KM' : `${formatDuration(quantity, rateType)} estimated service scope`
                    },
                    // Add implements as additional line items
                    ...selectedImplements.map(impl => ({
                        subCategoryId: impl.subCategoryId?._id || impl.subCategoryId,
                        title: impl.subCategoryId?.title || impl.title || 'Unknown Implement',
                        price: payAfterTrip ? 0 : (typeof impl.total === 'number' ? impl.total : (implementTotal || 0)),
                        quantity: 1,
                        description: payAfterTrip ? 'Included in per-km rate' : 'Matched field attachment'
                    }))
                ]
            };

            const res = await bookingService.create(payload);
            if (!res.success) {
                toastManager.error(res.message || 'Booking failed');
                setSubmitting(false);
                return;
            }
            // the server tells the farmer if the vendor's offer ran out or a coupon lost to the offer
            if (res.offerNotice) toastManager.info(res.offerNotice);

            // A place picked on the map is added to the farmer's saved addresses as the new default. A failure never blocks the booking.
            if (isCustomAddress && saveAsDefault && !addressBookFull && selectedAddress.lat != null && selectedAddress.lng != null) {
                try {
                    await userAuthService.updateProfile({
                        addresses: withNewDefault(allAddresses, {
                            addressLine1: selectedAddress.addressLine1,
                            addressLine2: selectedAddress.addressLine2 || '',
                            city: selectedAddress.city,
                            state: selectedAddress.state,
                            pincode: selectedAddress.pincode,
                            lat: selectedAddress.lat,
                            lng: selectedAddress.lng
                        })
                    });
                } catch {
                    toastManager.info('Booking placed, but we could not save this address.');
                }
            }

            const newBookingId = res.booking?._id || res.data?._id || res.data?.booking?._id || res._id || res.booking?.id || res.data?.id;

            if (effectivePaymentMethod === 'wallet' && newBookingId) {
                try {
                    await paymentService.processWalletPayment(newBookingId);
                    toastManager.success('Paid from wallet. Booking sent to the vendor.');
                } catch (wErr) {
                    toastManager.error(wErr.response?.data?.message || 'Wallet payment failed');
                    toastManager.warning('Payment was not completed. You can pay anytime from Booking Details.');
                }
                sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
                goToConfirmation(newBookingId);
                return;
            }

            if (effectivePaymentMethod === 'online' && newBookingId) {
                try {
                    toastManager.info('Initializing Razorpay payment...');
                    const orderRes = await paymentService.createOrder(newBookingId);

                    if (!orderRes.success) {
                        toastManager.error(orderRes.message || 'Failed to initialize payment');
                        sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
                        goToConfirmation(newBookingId);
                        return;
                    }

                    const razorpayKey = orderRes.data?.key || import.meta.env.VITE_RAZORPAY_KEY_ID;
                    // Razorpay can say "failed"/closed after a UPI app paid; the server may already have the payment (verify call or webhook)
                    const paidOnServer = () => waitForServerPayment(async () => {
                        const r = await bookingService.getById(newBookingId);
                        return !!(r.success && r.data?.paymentStatus === 'success');
                    });
                    const options = {
                        key: razorpayKey,
                        amount: Math.round((orderRes.data.amount || payableTotal) * 100),
                        currency: orderRes.data.currency || 'INR',
                        order_id: orderRes.data.orderId,
                        name: 'Agroyilt',
                        description: `Payment for ${equipment.name || 'Machinery Booking'}`,
                        handler: async function (response) {
                            try {
                                toastManager.info('Verifying payment...');
                                const verifyRes = await paymentService.verifyPayment({
                                    razorpay_order_id: response.razorpay_order_id,
                                    razorpay_payment_id: response.razorpay_payment_id,
                                    razorpay_signature: response.razorpay_signature
                                });

                                if (verifyRes.success) {
                                    toastManager.success('Payment successful! Booking Confirmed.');
                                } else {
                                    toastManager.error(verifyRes.message || 'Payment verification failed');
                                }
                            } catch (vErr) {
                                toastManager.error('Payment verification failed');
                            } finally {
                                sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
                                goToConfirmation(newBookingId);
                            }
                        },
                        prefill: {
                            name: authStorage.getUserData('user')?.name || 'Farmer',
                            contact: authStorage.getUserData('user')?.phone || ''
                        },
                        theme: {
                            color: '#047857'
                        },
                        modal: {
                            ondismiss: async function () {
                                if (await paidOnServer()) {
                                    toastManager.success('Payment successful! Booking Confirmed.');
                                    sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
                                    goToConfirmation(newBookingId);
                                    return;
                                }
                                toastManager.warning('Payment was not completed. You can pay anytime from Booking Details.');
                                sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
                                goToConfirmation(newBookingId);
                            }
                        }
                    };

                    const rzp = new window.Razorpay(options);
                    rzp.on('payment.failed', async function (resp) {
                        if (await paidOnServer()) {
                            toastManager.success('Payment successful! Booking Confirmed.');
                            sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
                            goToConfirmation(newBookingId);
                            return;
                        }
                        toastManager.error(`Payment failed: ${resp.error?.description || 'Transaction unsuccessful'}`);
                        sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
                        goToConfirmation(newBookingId);
                    });
                    rzp.open();
                    return;
                } catch (payErr) {
                    console.error('Online payment error:', payErr);
                    toastManager.error('Could not open payment window. Redirecting to confirmation.');
                    sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
                    goToConfirmation(newBookingId);
                    return;
                }
            }

            toastManager.success('Booking Dispatched to Vendor!');
            sessionStorage.removeItem(`machinery_booking_${equipment._id}`);
            if (newBookingId) {
                goToConfirmation(newBookingId);
            } else {
                navigate('/user/my-bookings', { replace: true });
            }
        } catch (err) {
            const errorMsg = err.response?.data?.errors?.[0]?.msg || err.response?.data?.message || 'Booking failed';
            toastManager.error(errorMsg);
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="min-h-screen bg-gradient-to-b from-emerald-50/40 via-slate-50 to-slate-50 pb-24 font-sans">
            {/* Header */}
            <div className="bg-white/90 backdrop-blur-xl border-b border-emerald-900/10 px-3.5 py-2.5 sticky top-0 z-40 shadow-[0_2px_12px_rgba(0,0,0,0.04)]">
                <div className="flex items-center gap-2.5 max-w-xl mx-auto mb-1.5">
                    <button 
                      onClick={() => navigate(-1)} 
                      className="w-8 h-8 rounded-xl bg-slate-100 hover:bg-emerald-50 hover:text-emerald-700 flex items-center justify-center text-slate-700 active:scale-95 transition-all flex-shrink-0 border border-slate-200/60 cursor-pointer" 
                      aria-label="Back"
                    >
                      <FiArrowLeft size={16}/>
                    </button>
                    <div>
                        <div className="flex items-center gap-1.5">
                          <h1 className="text-sm font-black text-slate-900 leading-tight">
                            Booking Receipt & Dispatch
                          </h1>
                          <span className="px-1.5 py-0.5 rounded-full text-[8.5px] font-black uppercase tracking-wider bg-emerald-100 text-emerald-800 border border-emerald-200">
                            Final Step
                          </span>
                        </div>
                        <p className="text-[10px] font-bold text-slate-400">Review specs, farm location & itemized bill</p>
                    </div>
                </div>

                {/* Polished 3-Step Flow Indicator (Step 3 Active) */}
                <div className="max-w-xl mx-auto pt-0.5 flex items-center justify-between">
                    <div className="flex items-center gap-1 text-[11px] font-black text-emerald-700 shrink-0">
                        <span className="w-4.5 h-4.5 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center text-[9px] font-black">✓</span>
                        <span>Specs</span>
                    </div>

                    <div className="h-[2px] flex-1 mx-2.5 bg-emerald-600 rounded-full" />

                    <div className="flex items-center gap-1 text-[11px] font-black text-emerald-700 shrink-0">
                        <span className="w-4.5 h-4.5 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center text-[9px] font-black">✓</span>
                        <span>Vendors</span>
                    </div>

                    <div className="h-[2px] flex-1 mx-2.5 bg-emerald-600 rounded-full" />

                    <div className="flex items-center gap-1 text-[11px] font-black text-emerald-800 shrink-0">
                        <span className="w-4.5 h-4.5 rounded-full bg-emerald-600 text-white flex items-center justify-center text-[9px] font-black ring-2 ring-emerald-500/20 shadow-xs">
                          3
                        </span>
                        <span>Checkout</span>
                    </div>
                </div>
            </div>

            <div className="max-w-xl mx-auto px-3.5 py-2.5 space-y-2.5">
                {/* Farm Location Card */}
                <div 
                  onClick={openAddressChange}
                  className="bg-white rounded-2xl p-3.5 shadow-xs border border-slate-200/80 cursor-pointer hover:border-emerald-400 transition-all group"
                >
                    <div className="flex justify-between items-center mb-2">
                        <div className="flex items-center gap-2">
                            <span className="w-6 h-6 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-200/60 font-black text-xs">
                                <FiMapPin size={13} />
                            </span>
                            <div>
                              <h3 className="text-xs font-black text-slate-900 uppercase tracking-wider">Farm Destination Address</h3>
                              <p className="text-[10px] font-semibold text-slate-400">Where the machine and operator will arrive</p>
                            </div>
                        </div>
                        <button 
                          type="button"
                          onClick={(e) => { e.stopPropagation(); openAddressChange(); }}
                          className="px-2.5 py-1 rounded-lg text-[11px] font-black text-emerald-700 bg-emerald-50 hover:bg-emerald-100/70 border border-emerald-200/60 transition-colors cursor-pointer"
                        >
                          Change
                        </button>
                    </div>
                    {selectedAddress ? (
                        <div className="bg-slate-50/80 rounded-xl p-2.5 border border-slate-100 space-y-0.5">
                            <p className="font-bold text-slate-900 text-xs leading-relaxed">{selectedAddress.addressLine1}</p>
                            <p className="text-[10px] text-slate-500 font-medium">
                                {selectedAddress.city ? `${selectedAddress.city}, ` : ''}{selectedAddress.state} {selectedAddress.pincode ? `• PIN: ${selectedAddress.pincode}` : ''}
                            </p>
                        </div>
                    ) : (
                        <div className="bg-amber-50/80 border border-amber-200 rounded-xl p-2.5 flex items-center gap-2 text-amber-900 text-xs font-bold">
                            <FiMapPin className="text-amber-600 shrink-0" size={14} />
                            <span className="text-[11px]">Tap to specify your farm field or survey number location...</span>
                        </div>
                    )}
                    {choosing && (
                        <div className="mt-2">
                            <SavedAddressChooser
                                addresses={savedAddresses}
                                selectedKey={selectedKey}
                                onSelect={useSavedAddress}
                                onPickOnMap={() => { setChoosing(false); setShowAddressModal(true); }}
                                onCancel={() => setChoosing(false)}
                            />
                        </div>
                    )}
                    {isCustomAddress && !choosing && (
                        <div className="mt-2" onClick={(e) => e.stopPropagation()}>
                            <label className={`flex items-start gap-2 select-none ${addressBookFull ? 'opacity-60' : 'cursor-pointer'}`}>
                                <input
                                    type="checkbox"
                                    checked={saveAsDefault && !addressBookFull}
                                    disabled={addressBookFull}
                                    onChange={(e) => setSaveAsDefault(e.target.checked)}
                                    className="mt-0.5 w-4 h-4 accent-emerald-600"
                                />
                                <span className="text-[11px] font-semibold text-slate-600 leading-snug">
                                    Also save this address and make it my default
                                    <span className="block text-[10px] font-medium text-slate-400">
                                        {addressBookFull
                                            ? `You already have ${MAX_SAVED_ADDRESSES} saved addresses. Delete one in Manage Addresses to save this.`
                                            : `Saved addresses: ${allAddresses.length} of ${MAX_SAVED_ADDRESSES}.`}
                                    </span>
                                </span>
                            </label>
                        </div>
                    )}
                </div>

                {/* Booking Summary Card */}
                <div className="bg-white rounded-2xl p-3.5 shadow-xs border border-slate-200/80">
                    <div className="flex items-center gap-2 mb-2.5">
                       <span className="w-6 h-6 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-200/60 font-black text-xs">
                          <FiCheckCircle size={13} />
                       </span>
                       <div>
                         <h3 className="text-xs font-black text-slate-900 uppercase tracking-wider">Machine & Slot Specs</h3>
                         <p className="text-[10px] font-semibold text-slate-400">Verified operator assignment</p>
                       </div>
                    </div>

                    {/* Equipment Snapshot */}
                    <div className="flex items-center gap-2.5 mb-2.5 p-2.5 bg-slate-50/80 rounded-xl border border-slate-100">
                        <div className="w-12 h-12 bg-white rounded-xl overflow-hidden shrink-0 border border-slate-200/80 flex items-center justify-center">
                           {equipment.images?.[0] ? (
                             <img src={equipment.images[0]} alt={equipment.name} className="w-full h-full object-cover" />
                           ) : (
                             <FiTruck size={20} className="text-slate-400" />
                           )}
                        </div>
                        <div className="min-w-0 flex-1">
                             <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="px-1.5 py-0.5 rounded text-[8.5px] font-black uppercase tracking-wider bg-emerald-100 text-emerald-800">
                                   {equipment.categoryId?.title || 'Machinery'}
                                </span>
                                {equipment.modelNumber && (
                                   <span className="text-[8.5px] font-bold text-slate-600 bg-white px-1.5 py-0.5 rounded border border-slate-200/70">
                                     {equipment.modelNumber}
                                   </span>
                                )}
                             </div>
                             <h4 className="text-xs font-black text-slate-900 truncate leading-snug mt-0.5">{equipment.name}</h4>
                             <p className="text-[10px] font-semibold text-slate-500 mt-0.5">
                               Vendor: <span className="text-slate-800 font-bold">{equipment.vendorId?.businessName || equipment.vendorId?.name || 'Verified Vendor'}</span>
                             </p>
                        </div>
                    </div>

                    {/* Schedule Specs */}
                    <div className="grid grid-cols-3 gap-1.5 p-2 bg-slate-50/80 rounded-xl border border-slate-100 text-center mb-2.5">
                        <div className="p-1">
                           <span className="text-[9.5px] font-bold text-slate-400 uppercase tracking-wider block mb-0.5">{isDayRental ? 'Pickup Date' : 'Date'}</span>
                           <span className="text-xs font-black text-slate-800 block truncate">{formatToDDMMYYYY(date)}</span>
                        </div>
                        <div className="p-1 border-x border-slate-200/70">
                           <span className="text-[9.5px] font-bold text-slate-400 uppercase tracking-wider block mb-0.5">{isDayRental ? 'Pickup Time' : 'Time Slot'}</span>
                           <span className="text-[10px] font-black text-slate-800 block truncate">{formatTimeSlotDisplay(slot, startTime, endTime)}</span>
                        </div>
                        <div className="p-1">
                           <span className="text-[9.5px] font-bold text-slate-400 uppercase tracking-wider block mb-0.5">Scope</span>
                           <span className="text-xs font-black text-emerald-800 block truncate">{formatDuration(quantity, rateType)}</span>
                        </div>
                    </div>

                    {/* Day-based rental: when it has to be back (each day is 24 hours from pickup) */}
                    {isDayRental && (
                        <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 mb-2.5 text-xs space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                                <span className="font-black text-emerald-900">Return by</span>
                                <span className="font-black text-slate-800 text-right">{formatAppDateTime(returnAtDate)}</span>
                            </div>
                            {/* Matches how the final bill is worked out (24-hour days from handover, 1 hour free) */}
                            <p className="text-[10.5px] font-semibold text-emerald-900/80 leading-snug">
                                You pay for the 24-hour days you actually keep it, counted from handover. Returning early? You pay only for the days used and any extra you paid is refunded. Keeping it more than 1 hour past the return time adds another day{equipment?.pricing?.daily?.price ? ` (₹${equipment.pricing.daily.price}/day)` : ''}.
                            </p>
                        </div>
                    )}

                    {rateType === 'hourly' && equipment?.categoryId?.fulfillmentMode === 'rental' && (
                        <p className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 mb-2.5 text-[10.5px] font-semibold text-emerald-900/80 leading-snug">
                            You pay for the hours you actually keep the machine, counted from handover (minimum 1 hour). Returning early? You pay only for the hours used and any extra you paid is refunded. Keeping it more than 10 minutes past a full hour adds another hour{equipment?.pricing?.hourly?.price ? ` (₹${equipment.pricing.hourly.price}/hr)` : ''}.
                        </p>
                    )}

                    {/* By-the-piece rental: how many the farmer wants (the vendor's stock is not shown to the farmer) */}
                    {Number(units) > 0 && (
                        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 mb-2.5 text-xs">
                            <span className="font-black text-amber-900">
                                📦 You want: {units} {equipment.categoryId?.unitLabel || 'piece'}{Number(units) > 1 ? 's' : ''}
                            </span>
                        </div>
                    )}

                    {approxBill && (
                        <div className="rounded-xl border border-teal-200 bg-teal-50/70 p-3 space-y-0.5">
                            <p className="text-[9.5px] font-black text-teal-800 uppercase tracking-wider">Approx. final bill</p>
                            <p className="text-lg font-black text-teal-900">~₹{approxTotal}</p>
                            <p className="text-[10px] font-semibold text-teal-700/90">
                                For about {estimatedKm} km (₹{approxBill.fare} + GST ₹{approxBill.tax}{travelCharge > 0 ? ` + travel ₹${travelCharge}` : ''}).
                                This is only an estimate. You pay for the actual road distance driven, and the final bill is shown when the trip ends.
                            </p>
                        </div>
                    )}

                    {/* Promo Code & Festival Offers */}
                    {!payAfterTrip && (
                      <CouponInput
                        bookingAmount={calculatedBasePrice || taxableBase || calculatedTotal}
                        appliedCoupon={appliedCoupon}
                        onApplyCoupon={(c) => setAppliedCoupon(c)}
                        onRemoveCoupon={() => setAppliedCoupon(null)}
                        categoryId={equipment.categoryId?._id || equipment.categoryId}
                        serviceId={equipment._id}
                        className="mb-2"
                      />
                    )}

                    {/* Itemized Digital Invoice Receipt */}
                    <div className="bg-gradient-to-b from-slate-50 to-emerald-50/30 p-3 rounded-xl border border-slate-200/80 space-y-1.5">
                        <div className="flex items-center justify-between pb-1.5 border-b border-dashed border-slate-200">
                          <span className="text-[9.5px] font-black text-slate-500 uppercase tracking-wider flex items-center gap-1">
                            <FiFileText size={11} className="text-emerald-700" /> Itemized Invoice Breakdown
                          </span>
                          <span className="text-[9px] font-black text-emerald-800 bg-emerald-100/70 px-1.5 py-0.5 rounded-full">
                            Rate Lock Guarantee
                          </span>
                        </div>

                        {/* Machine Base Line Item */}
                        <div className="flex justify-between items-start text-xs pt-0.5">
                          <div className="space-y-0.5 max-w-[65%]">
                            <p className="font-bold text-slate-800 leading-snug">{equipment.name}</p>
                            <span className="text-[9.5px] font-semibold text-slate-400 block">
                              {payAfterTrip && bookingData.distancePricing
                                ? `₹${bookingData.distancePricing.perKmRate}/km${bookingData.distancePricing.baseCharge > 0 ? ` · ₹${bookingData.distancePricing.baseCharge} covers the first ${bookingData.distancePricing.baseKm} km` : ''}`
                                : `${units ? `${units} ${equipment.categoryId?.unitLabel || 'piece'}${units > 1 ? 's' : ''} × ` : ''}${formatDuration(quantity, rateType)} estimated service scope`}
                            </span>
                            {payAfterTrip && (
                              <span className="text-[9.5px] font-bold text-teal-700 block">Final bill = actual road distance driven (shown live during the trip)</span>
                            )}
                          </div>
                          <span className="font-black text-slate-900 shrink-0 text-xs">
                            {payAfterTrip ? (approxBill ? `~₹${approxBill.fare}` : '—') : `₹${finalTractorTotal}`}
                          </span>
                        </div>

                        {/* Implements Line Items */}
                        {selectedImplements.map((impl, idx) => {
                          const implCost = typeof impl.total === 'number' ? impl.total : (implementTotal || 0);
                          return (
                            <div key={idx} className="flex justify-between items-start text-xs pt-0.5">
                              <div className="space-y-0.5 max-w-[65%]">
                                <p className="font-bold text-slate-800 leading-snug flex items-center gap-1">
                                  <FiTool size={10} className="text-emerald-700" />
                                  <span>{impl.title}</span>
                                </p>
                                <span className="text-[9.5px] font-semibold text-slate-400 block">Matched field attachment</span>
                              </div>
                              <div className="shrink-0 text-right">
                                {implCost > 0 && !payAfterTrip ? (
                                  <span className="font-black text-slate-900 text-xs">+ ₹{implCost}</span>
                                ) : (
                                  <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[9px] font-black uppercase tracking-wider bg-emerald-100 text-emerald-800 border border-emerald-200">
                                    {payAfterTrip ? 'In per-km rate' : 'Included in rate'}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}

                        {/* Conveyance / Visiting Fee */}
                        <div className="flex justify-between items-center text-xs pt-0.5">
                          <span className="font-bold text-slate-500 text-[11px]">Conveyance & Mobilization</span>
                          {visitingCharges > 0 ? (
                            <span className="font-bold text-slate-700 text-xs">+ ₹{visitingCharges}</span>
                          ) : (
                            <span className="font-black text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded text-[9.5px]">
                              FREE
                            </span>
                          )}
                        </div>

                        {/* Travel charge (admin-set, per km; goes to the vendor in full) */}
                        {travelCharge > 0 && (
                          <div className="flex justify-between items-start text-xs pt-0.5">
                            <div>
                              <span className="font-bold text-slate-500 text-[11px] block">Travel Charge</span>
                              <span className="text-[9.5px] font-semibold text-slate-400">
                                {travel?.distanceKm ? `${travel.distanceKm} km to your farm · ` : ''}paid to the vendor, no GST
                              </span>
                            </div>
                            <span className="font-bold text-slate-700 text-xs">+ ₹{travelCharge}</span>
                          </div>
                        )}

                        {/* GST */}
                        <div className="flex justify-between items-center text-xs pt-0.5">
                          <span className="font-bold text-slate-500 text-[11px]">
                            GST ({activeGstPercentage}%)
                          </span>
                          <span className="font-bold text-slate-700 text-xs">+ ₹{payAfterTrip ? (approxBill?.tax ?? 0) : (shownTax || 0)}</span>
                        </div>

                        {/* Platform fee */}
                        {(payAfterTrip ? (approxBill?.platformFee ?? 0) : shownPlatformFee) > 0 && (
                          <div className="flex justify-between items-center text-xs pt-0.5">
                            <span className="font-bold text-slate-500 text-[11px]">
                              Platform Fee ({platformFeePct}%)
                            </span>
                            <span className="font-bold text-slate-700 text-xs">+ ₹{payAfterTrip ? approxBill.platformFee : shownPlatformFee}</span>
                          </div>
                        )}

                        {/* Discount: the vendor's offer OR a coupon (never both) */}
                        {!payAfterTrip && chosenDiscount > 0 && (
                          <div className="flex justify-between items-start text-xs pt-1 border-t border-dashed border-emerald-200 text-emerald-800">
                            <span className="font-black flex items-start gap-1 text-[11px]">
                              <FiTag className="w-3 h-3 text-orange-500 mt-0.5" />
                              <span>
                                {couponWins
                                  ? `${appName} coupon (${appliedCoupon.code})`
                                  : `Offer by ${vendorOffer.vendorName || 'the vendor'}: ${vendorOffer.title}`}
                                {appliedCoupon && offerDiscount > 0 && (
                                  <span className="block text-[9.5px] font-semibold text-slate-500">
                                    {couponWins
                                      ? `Better than ${vendorOffer.vendorName || 'the vendor'}'s ₹${offerDiscount} offer. Only one discount per booking.`
                                      : `Better than your ${appName} coupon (₹${couponDiscount}). Only one discount per booking.`}
                                  </span>
                                )}
                              </span>
                            </span>
                            <span className="font-black text-xs text-emerald-700 shrink-0">- ₹{chosenDiscount}</span>
                          </div>
                        )}
                        {payAfterTrip && vendorOffer && (
                          <div className="flex justify-between items-start text-xs pt-1 border-t border-dashed border-emerald-200 text-emerald-800">
                            <span className="font-black flex items-center gap-1 text-[11px]">
                              <FiTag className="w-3 h-3 text-orange-500" />
                              <span>Offer by {vendorOffer.vendorName || 'the vendor'}: {vendorOffer.title}</span>
                            </span>
                            <span className="font-bold text-[10px] text-emerald-700 shrink-0">on the final bill</span>
                          </div>
                        )}

                        {/* Total Highlight */}
                        <div className="flex justify-between items-center pt-2 border-t border-slate-200">
                          <div>
                            <span className="text-[11px] font-black text-slate-900 uppercase tracking-wider block">{payAfterTrip ? 'Approx. total' : 'Total Payable'}</span>
                            <span className="text-[9.5px] font-semibold text-slate-400">{payAfterTrip ? 'Estimate only. Final bill uses the actual km driven' : 'All taxes & operator expenses included'}</span>
                          </div>
                          <span className="text-xl font-black text-emerald-800">{payAfterTrip ? `~₹${approxTotal ?? payableTotal}` : `₹${payableTotal}`}</span>
                        </div>
                    </div>
                </div>

                {/* Per-km: nothing is paid up front */}
                {payAfterTrip && (
                    <div className="bg-white rounded-2xl p-3.5 shadow-xs border border-teal-200 space-y-1.5">
                        <div className="flex items-center gap-2">
                            <span className="w-6 h-6 rounded-lg bg-teal-50 text-teal-700 flex items-center justify-center border border-teal-200/60 font-black text-xs">
                                <FiDollarSign size={13} />
                            </span>
                            <h3 className="text-xs font-black text-slate-900 uppercase tracking-wider">Pay after the trip</h3>
                        </div>
                        <p className="text-[10.5px] font-semibold text-slate-500 leading-snug">
                            You pay nothing now. When the trip ends, the final bill is made from the actual road distance driven, and you pay it then (cash or online).
                        </p>
                    </div>
                )}

                {/* Payment Selection Card */}
                {!payAfterTrip && (
                <div className="bg-white rounded-2xl p-3.5 shadow-xs border border-slate-200/80 space-y-2">
                    <div className="flex items-center gap-2">
                       <span className="w-6 h-6 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-200/60 font-black text-xs">
                          <FiDollarSign size={13} />
                       </span>
                       <div>
                         <h3 className="text-xs font-black text-slate-900 uppercase tracking-wider">Payment Method</h3>
                         <p className="text-[10px] font-semibold text-slate-400">Choose how to settle with the vendor</p>
                       </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2 pt-0.5">
                        {!allowed.loaded ? (
                            <p className="text-[11px] text-slate-500 py-2">Checking payment methods for this area...</p>
                        ) : (<>
                        {(!allowed.cash || !allowed.online) && (
                            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-xl px-3 py-2">
                                {!allowed.cash ? 'Cash payment is not available in this area. Please pay online.' : 'Online payment is not available in this area. Please pay on field.'}
                            </p>
                        )}
                        {/* Cash / Field Pay */}
                        {allowed.cash && (
<button 
                          type="button"
                          onClick={() => setPaymentMethod('cash')}
                          className={`p-2.5 rounded-xl border flex items-center justify-between transition-all text-left cursor-pointer
                            ${paymentMethod === 'cash' ? 'border-emerald-600 bg-emerald-50/60 shadow-xs ring-2 ring-emerald-500/10' : 'border-slate-100 hover:border-slate-200 bg-white'}`}
                        >
                            <div className="flex items-center gap-2.5">
                                <div className={`w-8 h-8 rounded-lg flex items-center justify-center font-black text-xs ${paymentMethod === 'cash' ? 'bg-gradient-to-br from-emerald-600 to-green-700 text-white shadow-2xs' : 'bg-slate-100 text-slate-400'}`}>
                                  ₹
                                </div>
                                <div>
                                  <div className="flex items-center gap-1.5">
                                    <span className={`text-xs font-black ${paymentMethod === 'cash' ? 'text-emerald-950' : 'text-slate-700'}`}>
                                      Pay on Field (Cash / Direct UPI)
                                    </span>
                                    <span className="text-[8px] font-black uppercase px-1.5 py-0.5 rounded-full bg-emerald-600 text-white">
                                      Recommended
                                    </span>
                                  </div>
                                  <p className="text-[9.5px] font-medium text-slate-400 mt-0.5">Pay vendor directly upon physical job completion</p>
                                </div>
                            </div>
                            {paymentMethod === 'cash' && <FiCheckCircle className="text-emerald-600 shrink-0" size={16} />}
                        </button>
)}

                        {/* Online Payment */}
                        {allowed.online && (
<button 
                          type="button"
                          onClick={() => setPaymentMethod('online')}
                          className={`p-2.5 rounded-xl border flex items-center justify-between transition-all text-left cursor-pointer
                            ${paymentMethod === 'online' ? 'border-emerald-600 bg-emerald-50/60 shadow-xs ring-2 ring-emerald-500/10' : 'border-slate-100 hover:border-slate-200 bg-white'}`}
                        >
                            <div className="flex items-center gap-2.5">
                                <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${paymentMethod === 'online' ? 'bg-gradient-to-br from-emerald-600 to-green-700 text-white shadow-2xs' : 'bg-slate-100 text-slate-400'}`}>
                                    <FiCreditCard className="w-4 h-4" />
                                </div>
                                <div>
                                  <span className={`text-xs font-black block ${paymentMethod === 'online' ? 'text-emerald-950' : 'text-slate-700'}`}>
                                    Pay Online (Advance Escrow)
                                  </span>
                                  <p className="text-[9.5px] font-medium text-slate-400 mt-0.5">UPI · Credit/Debit Cards · Netbanking</p>
                                </div>
                            </div>
                            {paymentMethod === 'online' && <FiCheckCircle className="text-emerald-600 shrink-0" size={16} />}
                        </button>
)}

                        {allowed.wallet && (
                        <button
                          type="button"
                          onClick={() => setPaymentMethod('wallet')}
                          className={`p-2.5 rounded-xl border flex items-center justify-between transition-all text-left cursor-pointer
                            ${paymentMethod === 'wallet' ? 'border-emerald-600 bg-emerald-50/60 shadow-xs ring-2 ring-emerald-500/10' : 'border-slate-100 hover:border-slate-200 bg-white'}`}
                        >
                            <div className="flex items-center gap-2.5">
                                <div className={`w-8 h-8 rounded-lg flex items-center justify-center font-black text-xs ${paymentMethod === 'wallet' ? 'bg-gradient-to-br from-emerald-600 to-green-700 text-white shadow-2xs' : 'bg-slate-100 text-slate-400'}`}>
                                    ₹
                                </div>
                                <div>
                                  <span className={`text-xs font-black block ${paymentMethod === 'wallet' ? 'text-emerald-950' : 'text-slate-700'}`}>
                                    Pay from Wallet
                                  </span>
                                  <p className="text-[9.5px] font-medium text-slate-400 mt-0.5">{walletNote}</p>
                                </div>
                            </div>
                            {paymentMethod === 'wallet' && <FiCheckCircle className="text-emerald-600 shrink-0" size={16} />}
                        </button>
                        )}
                        </>)}
                    </div>
                </div>
                )}

                {/* Trust & Safety Seals */}
                <div className="grid grid-cols-3 gap-2 pt-0.5">
                  <div className="bg-white rounded-xl p-2.5 border border-slate-200/80 flex items-center gap-1.5 shadow-2xs">
                    <FiShield className="text-emerald-600 shrink-0" size={15} />
                    <div>
                      <p className="text-[9.5px] font-black text-slate-900 leading-tight">Price Protection</p>
                      <p className="text-[8.5px] text-slate-400 font-semibold leading-tight">Zero hidden fees</p>
                    </div>
                  </div>
                  <div className="bg-white rounded-xl p-2.5 border border-slate-200/80 flex items-center gap-1.5 shadow-2xs">
                    <FiClock className="text-amber-600 shrink-0" size={15} />
                    <div>
                      <p className="text-[9.5px] font-black text-slate-900 leading-tight">Play & Pause</p>
                      <p className="text-[8.5px] text-slate-400 font-semibold leading-tight">No breakdown fee</p>
                    </div>
                  </div>
                  <div className="bg-white rounded-xl p-2.5 border border-slate-200/80 flex items-center gap-1.5 shadow-2xs">
                    <FiCheckCircle className="text-emerald-600 shrink-0" size={15} />
                    <div>
                      <p className="text-[9.5px] font-black text-slate-900 leading-tight">1-to-1 Dispatch</p>
                      <p className="text-[8.5px] text-slate-400 font-semibold leading-tight">Verified vendor</p>
                    </div>
                  </div>
                </div>
            </div>

            {/* Floating Island Action Bar */}
            <div className="fixed bottom-0 inset-x-0 z-40 bg-white/90 backdrop-blur-xl px-3.5 py-2.5 shadow-[0_-4px_20px_rgba(0,0,0,0.06)] border-t border-slate-200/80">
                <div className="max-w-xl mx-auto flex items-center justify-between gap-3">
                    <div>
                        <p className="text-[9px] font-black text-slate-400 uppercase tracking-wider leading-none mb-0.5">{payAfterTrip ? 'Approx. bill' : 'Total Payable'}</p>
                        <h4 className="text-xl font-black text-slate-900 leading-none">{payAfterTrip ? `~₹${approxTotal ?? payableTotal}` : `₹${payableTotal}`}</h4>
                        <span className="text-[9.5px] font-bold text-emerald-700 mt-0.5 block">
                          {payAfterTrip ? 'Pay after the trip' : (!allowed.loaded ? 'Checking payment options...' : (paymentMethod === 'cash' ? 'Pay on field after work' : paymentMethod === 'wallet' ? 'Pay from Wallet' : 'Online payment'))}
                        </span>
                    </div>
                    <button
                        onClick={() => setShowPaymentConfirmModal(true)}
                        disabled={submitting || (!payAfterTrip && !allowed.loaded)}
                        className={`px-5 py-2.5 rounded-xl font-black text-xs uppercase tracking-wider shadow-md transition-all cursor-pointer
                          ${(submitting || (!payAfterTrip && !allowed.loaded)) ? 'bg-slate-200 text-slate-400 cursor-not-allowed' : 'bg-gradient-to-r from-emerald-600 via-emerald-700 to-green-800 hover:from-emerald-700 hover:to-green-900 text-white shadow-emerald-700/25 active:scale-95'}`}
                    >
                        {submitting ? 'Dispatching...' : 'Dispatch Request ➔'}
                    </button>
                </div>
            </div>

            <AddressSelectionModal 
              isOpen={showAddressModal}
              onClose={() => setShowAddressModal(false)}
              houseNumber={houseNumber}
              onHouseNumberChange={setHouseNumber}
              onSave={(houseNo, location) => {
                  const comps = Array.isArray(location?.components) ? location.components : [];
                  setSelectedAddress({
                      addressLine1: location?.address || '',
                      addressLine2: houseNo || '',
                      city: comps.find(c => c?.types?.includes('locality'))?.long_name || '',
                      state: comps.find(c => c?.types?.includes('administrative_area_level_1'))?.long_name || '',
                      pincode: comps.find(c => c?.types?.includes('postal_code'))?.long_name || '',
                      lat: location?.lat,
                      lng: location?.lng
                  });
                  setIsCustomAddress(true);
                  setSelectedKey(null);
                  setChoosing(false);
                  setShowAddressModal(false);
              }}
            />

            {/* ══════════ Payment Confirmation Modal ══════════ */}
            {showPaymentConfirmModal && (
              <div className="fixed inset-0 z-[9999] flex items-end justify-center">
                <div
                  className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm"
                  onClick={() => setShowPaymentConfirmModal(false)}
                />

                <div className="relative bg-white w-full max-w-lg rounded-t-[36px] shadow-2xl z-10 overflow-hidden border border-slate-100" style={{ maxHeight: '90vh' }}>
                  <div className="h-1.5 w-full bg-gradient-to-r from-emerald-600 via-emerald-700 to-green-800" />

                  {/* Drag pill */}
                  <div className="flex justify-center pt-3 pb-1">
                    <div className="w-12 h-1.5 bg-slate-200 rounded-full" />
                  </div>

                  <div className="px-6 pb-8 pt-2">
                    {/* Header */}
                    <div className="flex items-center justify-between mb-5">
                      <div>
                        <h3 className="text-lg font-black text-slate-900">Confirm Booking Dispatch</h3>
                        <p className="text-[11px] text-slate-400 font-bold mt-0.5">Dispatched directly to your selected vendor</p>
                      </div>
                      <button
                        onClick={() => setShowPaymentConfirmModal(false)}
                        className="w-8 h-8 bg-slate-100 rounded-full flex items-center justify-center text-slate-500 hover:bg-slate-200 transition-colors"
                      >
                        ✕
                      </button>
                    </div>

                    {/* Amount Banner */}
                    <div className="rounded-2xl px-5 py-4 mb-5 flex items-center justify-between bg-gradient-to-r from-emerald-50 to-teal-50/60 border border-emerald-200/60">
                      <div>
                        <p className="text-[10px] font-black text-emerald-800 uppercase tracking-widest">{payAfterTrip ? 'Approx. bill (pay after trip)' : 'Payable Amount'}</p>
                        <p className="text-2xl font-black text-emerald-950">{payAfterTrip ? `~₹${approxTotal ?? payableTotal}` : `₹${payableTotal}`}</p>
                      </div>
                      <div className="w-12 h-12 rounded-2xl flex items-center justify-center bg-emerald-700 text-white shadow-sm">
                        <FiTruck className="w-6 h-6" />
                      </div>
                    </div>

                    {/* Payment Options Selection */}
                    {payAfterTrip ? (
                      <p className="text-[11px] font-semibold text-slate-500 leading-snug mb-6">
                        Nothing is charged now. You pay after the trip, once the final bill is made from the actual distance driven.
                      </p>
                    ) : (<>
                    <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-3">Settlement Method</p>
                    <div className="flex flex-col gap-2.5 mb-6">
                      {!allowed.loaded ? (
                        <p className="text-[11px] text-slate-500 py-2">Checking payment methods for this area...</p>
                      ) : (<>
                      {(!allowed.cash || !allowed.online) && (
                        <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-100 rounded-xl px-3 py-2">
                          {!allowed.cash ? 'Cash payment is not available in this area. Please pay online.' : 'Online payment is not available in this area. Please pay on field.'}
                        </p>
                      )}
                      {allowed.cash && (
<button
                        type="button"
                        onClick={() => setPaymentMethod('cash')}
                        className={`p-4 rounded-2xl border-2 flex items-center justify-between transition-all text-left cursor-pointer ${
                          paymentMethod === 'cash'
                            ? 'border-emerald-600 bg-emerald-50/70 shadow-sm'
                            : 'border-slate-100 hover:border-slate-200 bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          <div className={`w-10 h-10 rounded-xl flex items-center justify-center transition-all ${
                            paymentMethod === 'cash' ? 'bg-emerald-600 text-white shadow-sm' : 'bg-slate-100 text-slate-400'
                          }`}>
                            <FiDollarSign className="w-5 h-5" />
                          </div>
                          <div>
                            <span className={`text-xs font-black block ${ paymentMethod === 'cash' ? 'text-emerald-950' : 'text-slate-700'}`}>
                              Pay on Field (Cash / Direct UPI)
                            </span>
                            <span className="text-[10px] font-semibold text-slate-400">Pay vendor on farm after job completion</span>
                          </div>
                        </div>
                        <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center transition-all ${
                          paymentMethod === 'cash' ? 'border-emerald-600 bg-emerald-600' : 'border-slate-300'
                        }`}>
                          {paymentMethod === 'cash' && <div className="w-2 h-2 bg-white rounded-full" />}
                        </div>
                      </button>
)}

                      {allowed.online && (
<button
                        type="button"
                        onClick={() => setPaymentMethod('online')}
                        className={`p-4 rounded-2xl border-2 flex items-center justify-between transition-all text-left cursor-pointer ${
                          paymentMethod === 'online'
                            ? 'border-emerald-600 bg-emerald-50/70 shadow-sm'
                            : 'border-slate-100 hover:border-slate-200 bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          <div className={`w-10 h-10 rounded-xl flex items-center justify-center transition-all ${
                            paymentMethod === 'online' ? 'bg-emerald-600 text-white shadow-sm' : 'bg-slate-100 text-slate-400'
                          }`}>
                            <FiCreditCard className="w-5 h-5" />
                          </div>
                          <div>
                            <span className={`text-xs font-black block ${ paymentMethod === 'online' ? 'text-emerald-950' : 'text-slate-700'}`}>
                              Pay Online Advance
                            </span>
                            <span className="text-[10px] font-semibold text-slate-400">UPI · Cards · Netbanking</span>
                          </div>
                        </div>
                        <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center transition-all ${
                          paymentMethod === 'online' ? 'border-emerald-600 bg-emerald-600' : 'border-slate-300'
                        }`}>
                          {paymentMethod === 'online' && <div className="w-2 h-2 bg-white rounded-full" />}
                        </div>
                      </button>
)}

                      {allowed.wallet && (
                      <button
                        type="button"
                        onClick={() => setPaymentMethod('wallet')}
                        className={`p-4 rounded-2xl border-2 flex items-center justify-between transition-all text-left cursor-pointer ${
                          paymentMethod === 'wallet' ? 'border-emerald-600 bg-emerald-50/70 shadow-sm' : 'border-slate-100 hover:border-slate-200 bg-white'
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          <div className={`w-10 h-10 rounded-xl flex items-center justify-center font-black transition-all ${
                            paymentMethod === 'wallet' ? 'bg-emerald-600 text-white shadow-sm' : 'bg-slate-100 text-slate-400'
                          }`}>
                            ₹
                          </div>
                          <div>
                            <span className={`text-xs font-black block ${ paymentMethod === 'wallet' ? 'text-emerald-950' : 'text-slate-700'}`}>
                              Pay from Wallet
                            </span>
                            <span className="text-[10px] font-semibold text-slate-400">{walletNote}</span>
                          </div>
                        </div>
                        <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center transition-all ${
                          paymentMethod === 'wallet' ? 'border-emerald-600 bg-emerald-600' : 'border-slate-300'
                        }`}>
                          {paymentMethod === 'wallet' && <div className="w-2 h-2 bg-white rounded-full" />}
                        </div>
                      </button>
                      )}
                      </>)}
                    </div>
                    </>)}

                    {/* Dispatch Action */}
                    <button
                      onClick={() => {
                        setShowPaymentConfirmModal(false);
                        setTimeout(() => handleConfirmBooking(), 150);
                      }}
                      disabled={submitting || (!payAfterTrip && !allowed.loaded) || walletShort}
                      className="w-full py-4 rounded-2xl text-white font-black text-xs uppercase tracking-wider bg-gradient-to-r from-emerald-600 via-emerald-700 to-green-800 hover:from-emerald-700 hover:to-green-900 transition-all active:scale-95 shadow-lg shadow-emerald-700/25 cursor-pointer disabled:opacity-60"
                    >
                      {submitting ? 'Dispatching...' : (payAfterTrip ? 'Confirm & Dispatch ➔' : `Confirm & Dispatch (₹${payableTotal}) ➔`)}
                    </button>

                    <p className="text-center text-[10px] text-slate-400 font-bold mt-3 flex items-center justify-center gap-1">
                      <FiLock size={12} className="text-emerald-600" /> 100% Protected Agroyilt Direct Dispatch
                    </p>
                  </div>
                </div>
              </div>
            )}
        </div>
    );
};

export default MachineryCheckout;
