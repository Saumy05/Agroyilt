const VendorEquipment = require('../../models/VendorEquipment');
const Vendor = require('../../models/Vendor');
const Settings = require('../../models/Settings');
const { parseTimeToMinutes, parseSlotInterval, isIntervalOverlapping, rentalSpan, appInstantMs, DAY_MS } = require('../../utils/timeSlotHelper');
const { getPlatformFeePercentage, computePlatformFee } = require('../../utils/vendorPayout');

/**
 * Public Equipment Controllers (For Farmers)
 * Handles browsing and viewing details of equipment without needing login.
 */

// GET /api/public/equipment
exports.getPublicEquipment = async (req, res) => {
  try {
    const { cityId, stateId, districtId, subDistrictId, categoryId, implementId, search, isFeatured, lat, lng, radius, mode } = req.query;

    const query = { status: { $in: ['active', 'approved'] } }; // Only show active/approved equipment

    let vendorDistanceMap = {};
    let hasGeoFilter = false;

    // Dynamic Vendor/Service distance logic
    if (lat && lng && lat !== 'undefined' && lng !== 'undefined') {
        hasGeoFilter = true;
        const userLat = parseFloat(lat);
        const userLng = parseFloat(lng);
        const searchRadius = (parseInt(radius) || 50) * 1000; // Search within 50km by default

        const nearbyVendors = await Vendor.aggregate([
            {
                $geoNear: {
                    near: { type: "Point", coordinates: [userLng, userLat] },
                    distanceField: "calculatedDistance", 
                    maxDistance: searchRadius,
                    spherical: true,
                    distanceMultiplier: 0.001 // Convert meters to km
                }
            },
            {
                $match: {
                    $expr: {
                        // Ensure user is within the vendor's delivery radius (default 50km if not set)
                        $lte: ["$calculatedDistance", { $ifNull: ["$shopDetails.deliveryRadius", 50] }]
                    }
                }
            },
            {
                $project: { _id: 1, calculatedDistance: 1 }
            }
        ]);

        nearbyVendors.forEach(v => {
            vendorDistanceMap[v._id.toString()] = v.calculatedDistance;
        });

        const geoVendorIds = nearbyVendors.map(v => v._id);
        query.vendorId = { $in: geoVendorIds };
    }

    // Geographic Scope Filtering: GLOBAL_INDIA + matching State/District/Sub-District/Legacy City
    const hasGeoScope = Boolean(stateId || districtId || subDistrictId || cityId);
    if (hasGeoScope) {
        const mongoose = require('mongoose');
        const geoConditions = [
            { scope: 'GLOBAL_INDIA' }
        ];

        if (subDistrictId && mongoose.Types.ObjectId.isValid(subDistrictId)) {
            geoConditions.push({ subDistrictId: new mongoose.Types.ObjectId(subDistrictId) });
        }
        if (districtId && mongoose.Types.ObjectId.isValid(districtId)) {
            geoConditions.push({ districtId: new mongoose.Types.ObjectId(districtId) });
        }
        if (stateId && mongoose.Types.ObjectId.isValid(stateId)) {
            geoConditions.push({ stateId: new mongoose.Types.ObjectId(stateId) });
        }
        if (cityId) {
            geoConditions.push({ cityIds: cityId });
        }

        if (hasGeoFilter) {
            const vendorScopeFilter = [];
            if (districtId && mongoose.Types.ObjectId.isValid(districtId)) {
                vendorScopeFilter.push({ districtId: new mongoose.Types.ObjectId(districtId) });
            }
            if (stateId && mongoose.Types.ObjectId.isValid(stateId)) {
                vendorScopeFilter.push({ stateId: new mongoose.Types.ObjectId(stateId) });
            }
            if (cityId) {
                vendorScopeFilter.push({ cityId });
            }
            if (vendorScopeFilter.length > 0) {
                const scopedVendors = await Vendor.find({ $or: vendorScopeFilter }).select('_id');
                const scopedVendorIds = scopedVendors.map(v => v._id.toString());
                query.vendorId.$in = query.vendorId.$in.filter(id => scopedVendorIds.includes(id.toString()));
            }
        }

        query.$or = geoConditions;
    }
    
    if (categoryId) query.categoryId = categoryId;

    // mode=rental -> only machines whose category is marked 'rental' by admin
    if (mode === 'rental') {
      const Category = require('../../models/Category');
      const rentalCats = await Category.find({ fulfillmentMode: 'rental' }).select('_id').lean();
      const rentalIds = rentalCats.map(c => c._id.toString());
      if (categoryId) {
        if (!rentalIds.includes(String(categoryId))) return res.json({ success: true, count: 0, data: [] });
      } else {
        query.categoryId = { $in: rentalIds };
      }
    }
    if (isFeatured) query.isFeatured = true;

    if (implementId) {
      query.$or = [
        { 'implements.subCategoryId': implementId },
        { subCategoryIds: implementId } // For backward compatibility
      ];
    }

    if (search) {
      const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escapedSearch, 'i');

      const matchingVendors = await Vendor.find({ name: searchRegex }).select('_id');
      const vendorIds = matchingVendors.map(v => v._id);

      const searchCondition = {
        $or: [
          { name: searchRegex },
          { vendorId: { $in: vendorIds } }
        ]
      };

      if (query.$or) {
        query.$and = [
          { $or: query.$or },
          searchCondition
        ];
        delete query.$or;
      } else {
        query.$or = searchCondition.$or;
      }
    }

    let equipment = await VendorEquipment.find(query)
      .populate('categoryId', 'title slug homeIconUrl rentByUnit unitLabel fulfillmentMode')
      .populate('subCategoryIds', 'title slug')
      .populate('implements.subCategoryId', 'title slug')
      .populate('vendorId', 'name phone rating avatar')
      .populate('stateId', 'name code')
      .populate('districtId', 'name')
      .populate('subDistrictId', 'name')
      .sort({ createdAt: -1 })
      .lean();

    // Map calculated distances to equipment
    if (hasGeoFilter) {
        equipment = equipment.map(eq => ({
            ...eq,
            distance: eq.vendorId && vendorDistanceMap[eq.vendorId._id.toString()] !== undefined 
                        ? vendorDistanceMap[eq.vendorId._id.toString()] 
                        : null
        }));
    }

    // Rental machines: say when each is booked / out, so a machine already on rent is not shown as free
    try {
      const { getRentalAvailability } = require('../../services/equipmentAvailability');
      const availability = await getRentalAvailability(equipment.filter((e) => !e.categoryId?.rentByUnit));
      equipment = equipment.map((e) => (e.categoryId?.rentByUnit
        ? e
        : { ...e, availability: availability.get(String(e._id)) || { busyNow: false, openEnded: false, availableFrom: null, booked: [] } }));
    } catch (availErr) {
      console.error('Rental availability lookup failed (catalog still served):', availErr.message);
    }

    res.status(200).json({
      success: true,
      count: equipment.length,
      data: equipment
    });
  } catch (error) {
    console.error('Get public equipment error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch machinery catalog'
    });
  }
};

// GET /api/public/equipment/:id
exports.getPublicEquipmentById = async (req, res) => {
  try {
    const equipment = await VendorEquipment.findOne({
      _id: req.params.id,
      status: { $in: ['active', 'approved'] }
    })
      .populate('categoryId', 'title slug homeIconUrl rentByUnit unitLabel fulfillmentMode')
      .populate('subCategoryIds', 'title slug')
      .populate('implements.subCategoryId', 'title slug')
      .populate('vendorId', 'name phone rating avatar address')
      .populate('stateId', 'name code')
      .populate('districtId', 'name')
      .populate('subDistrictId', 'name')
      .lean();

    if (!equipment) {
      return res.status(404).json({
        success: false,
        message: 'Machinery not found or not yet approved'
      });
    }

    let availability;
    if (!equipment.categoryId?.rentByUnit) {
      try {
        const { getRentalAvailability } = require('../../services/equipmentAvailability');
        availability = (await getRentalAvailability([equipment])).get(String(equipment._id))
          || { busyNow: false, openEnded: false, availableFrom: null, booked: [] };
      } catch (availErr) {
        console.error('Rental availability lookup failed (details still served):', availErr.message);
      }
    }

    res.status(200).json({
      success: true,
      data: availability ? { ...equipment, availability } : equipment
    });
  } catch (error) {
    console.error('Get public equipment by ID error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch machinery details'
    });
  }
};

// GET /api/public/equipment/:id/availability
exports.checkAvailability = async (req, res) => {
  try {
    const { id } = req.params;
    const { date, timeSlot } = req.query;
    if (!date) {
      return res.status(400).json({ success: false, message: 'Date is required' });
    }

    const Booking = require('../../models/Booking');
    const { BOOKING_STATUS } = require('../../utils/constants');

    // A rental machine can be out for days: check the whole period asked for (date + time slot, or `days` of 24 hours from the start time)
    const machine = await VendorEquipment.findById(id).populate('categoryId', 'fulfillmentMode rentByUnit').lean();
    if (machine?.categoryId?.fulfillmentMode === 'rental' && !machine.categoryId.rentByUnit) {
      const { getRentalAvailability } = require('../../services/equipmentAvailability');
      const [slotStart, slotEnd] = String(timeSlot || '').split('-').map((t) => t.trim());
      const startMs = appInstantMs(date, slotStart || '00:00');
      const days = Math.floor(Number(req.query.days));
      let endMs = null;
      if (days >= 1) endMs = startMs === null ? null : startMs + days * DAY_MS;
      else if (slotEnd) {
        const sameDayEnd = appInstantMs(date, slotEnd);
        if (sameDayEnd !== null && startMs !== null) endMs = sameDayEnd > startMs ? sameDayEnd : sameDayEnd + DAY_MS;
      } else if (startMs !== null) endMs = appInstantMs(date, '23:59') + 60000;
      if (startMs !== null && endMs !== null) {
        const { booked } = (await getRentalAvailability([machine])).get(String(machine._id)) || { booked: [] };
        const clash = booked.find((p) => new Date(p.start).getTime() < endMs && (p.end === null || new Date(p.end).getTime() > startMs));
        return res.status(200).json({
          success: true,
          available: !clash,
          message: clash
            ? (clash.end ? `Already booked until ${new Date(clash.end).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase()}` : 'Currently on rent and not returned yet')
            : 'Slot is available'
        });
      }
    }

    const startOfDay = new Date(new Date(date).setHours(0, 0, 0, 0));
    const endOfDay = new Date(new Date(date).setHours(23, 59, 59, 999));

    const activeBookings = await Booking.find({
      $or: [{ equipmentId: id }, { serviceId: id }],
      scheduledDate: { $gte: startOfDay, $lte: endOfDay },
      status: {
        $in: [
          BOOKING_STATUS.REQUESTED,
          BOOKING_STATUS.CONFIRMED,
          BOOKING_STATUS.ACCEPTED,
          BOOKING_STATUS.ASSIGNED,
          BOOKING_STATUS.JOURNEY_STARTED,
          BOOKING_STATUS.IN_PROGRESS,
          BOOKING_STATUS.WORK_DONE
        ]
      }
    });

    let available = true;
    let conflictDetails = null;

    if (timeSlot) {
      const reqInterval = parseSlotInterval(timeSlot, null, 'hourly');
      for (const b of activeBookings) {
        const bInterval = parseSlotInterval(b.timeSlot, b.scheduledTime, b.rental_type);
        if (isIntervalOverlapping(bInterval, reqInterval)) {
          available = false;
          conflictDetails = bInterval.isFullDay
            ? 'Already booked for full day on this date'
            : `Slot overlaps with existing booking (${bInterval.rawStart || 'Booked'} - ${bInterval.rawEnd || ''})`;
          break;
        }
      }
    } else if (activeBookings.length > 0) {
      available = false;
      conflictDetails = 'Already has active bookings on this date';
    }

    res.status(200).json({
      success: true,
      available,
      message: available ? 'Slot is available' : (conflictDetails || 'Slot is unavailable')
    });
  } catch (error) {
    console.error('Check availability error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to check availability'
    });
  }
};

/**
 * Find qualified nearby vendors for a specific tractor/equipment job
 * Validates: Category, Implement compatibility, Horsepower (HP), Real Availability
 * Calculates exact upfront price for each vendor.
 */
exports.findQualifiedVendors = async (req, res) => {
  try {
    const params = { ...(req.query || {}), ...(req.body || {}) };
    const {
      categoryId,
      implementId,
      minHp,
      maxHp,
      rental_type = 'hourly',
      landSize,
      durationHours,
      durationMinutes,
      estimatedDuration,
      date,
      timeSlot,
      lat,
      lng,
      radius = 50
    } = params;

    if (!categoryId) {
      return res.status(400).json({ success: false, message: 'Machinery category is required' });
    }
    if (!date) {
      return res.status(400).json({ success: false, message: 'Booking date is required' });
    }

    const Category = require('../../models/Category');
    const Booking = require('../../models/Booking');
    const { BOOKING_STATUS } = require('../../utils/constants');
    const { calculateDistance } = require('../../services/locationService');

    const catObj = await Category.findById(categoryId);
    const categoryTitle = catObj ? catObj.title : 'Machinery';

    // 0. Fetch global settings for pricing integrity
    const settings = await Settings.findOne({ type: 'global' });
    const visitingCharges = (settings && typeof settings.visitedCharges === 'number') ? settings.visitedCharges : 49;
    const gstPercentage = typeof settings?.rentalGstPercentage === 'number' ? settings.rentalGstPercentage : 5;
    const platformFeePercentage = getPlatformFeePercentage(settings);

    // 1. Calculate Multiplier and Normalized Interval
    const reqInterval = parseSlotInterval(timeSlot, null, rental_type);
    let multiplier = 1;
    if (rental_type === 'hourly') {
      let minutes = reqInterval.endMinutes - reqInterval.startMinutes;
      if (minutes < 0) minutes += 1440;
      if (minutes <= 0) minutes = 60;
      if (durationMinutes) minutes = Number(durationMinutes);
      else if (durationHours) minutes = Number(durationHours) * 60;
      multiplier = Math.max(0.5, minutes / 60);
    } else if (rental_type === 'land_based') {
      const area = parseFloat(String(landSize || '1').replace(/[^\d.]/g, ''));
      multiplier = isNaN(area) || area <= 0 ? 1 : Math.max(0.5, area);
    } else if (rental_type === 'daily' || rental_type === 'monthly') {
      const days = parseInt(estimatedDuration || '1', 10);
      multiplier = isNaN(days) || days <= 0 ? 1 : days;
      if (rental_type === 'monthly') multiplier *= 30;
    }

    // Per-km (trolley) jobs: admin's tier or implement distance pricing
    let distancePricing = null;
    if (rental_type === 'distance_based') {
      const distSvc = require('../../services/distanceTripService');
      let found = await distSvc.resolveImplementDistancePricing(implementId, categoryId);
      
      // Fallback: check if any vendor has listed this implement with distance_based pricing
      if (!found && implementId) {
        const VendorEquipment = require('../../models/VendorEquipment');
        const vendorEq = await VendorEquipment.findOne({
          'implements.subCategoryId': implementId,
          'implements.pricing.distance_based.isEnabled': true
        }).select('implements').lean();
        if (vendorEq) {
          const imp = (vendorEq.implements || []).find(i => String(i.subCategoryId) === String(implementId));
          const vdp = imp?.pricing?.distance_based;
          if (vdp && (Number(vdp.perKmRate || vdp.price) > 0 || Number(vdp.baseCharge) > 0)) {
            found = {
              baseKm: Number(vdp.baseKm) || 0,
              baseCharge: Number(vdp.baseCharge) || 0,
              perKmRate: Number(vdp.perKmRate || vdp.price) || 0
            };
          }
        }
      }

      // Default fallback for Trolley / Trailer implements
      if (!found && implementId) {
        const Category = require('../../models/Category');
        const impl = await Category.findById(implementId).select('title').lean();
        if (impl && (/trailer|trolley|ट्राली|ट्रॉली/i).test(impl.title)) {
          found = { baseKm: 0, baseCharge: 0, perKmRate: 25 };
        }
      }

      // A category the admin marked "charged per km": the machine itself is booked per km, with no attachment.
      // There is no admin tier, so only vendors who set their own per-km rate come through below.
      if (!found && !implementId && categoryId) {
        const cat = await require('../../models/Category').findById(categoryId).select('chargedPerKm fulfillmentMode').lean();
        if (cat?.chargedPerKm && cat.fulfillmentMode !== 'rental') found = { baseKm: 0, baseCharge: 0, perKmRate: 0 };
      }

      if (!found) {
        return res.status(200).json({ success: true, data: [], message: 'Per-km pricing is not available for this attachment.' });
      }
      distancePricing = distSvc.pricingFromService({ distance_pricing: found });
    }

    // 2. Find nearby approved vendors
    const vendorQuery = {
      approvalStatus: 'approved',
      isActive: true
    };

    let nearbyVendors = await Vendor.find(vendorQuery)
      .select('name businessName phone avatar rating totalJobs geoLocation shopDetails address')
      .lean();

    // Attach distance
    const userLocation = (lat && lng && !isNaN(Number(lat)) && !isNaN(Number(lng)))
      ? { lat: Number(lat), lng: Number(lng) }
      : null;

    if (userLocation) {
      nearbyVendors = nearbyVendors.map(v => {
        let dist = 10;
        let vLat = v.address?.lat || v.shopDetails?.shopLocation?.lat;
        let vLng = v.address?.lng || v.shopDetails?.shopLocation?.lng;
        if ((!vLat || !vLng) && v.geoLocation?.coordinates?.length === 2) {
          const [gLng, gLat] = v.geoLocation.coordinates;
          if (gLat !== 0 || gLng !== 0) {
            vLat = gLat;
            vLng = gLng;
          }
        }
        if (vLat && vLng) {
          dist = calculateDistance(userLocation, { lat: vLat, lng: vLng });
        }
        return { ...v, distance: Math.round(dist * 10) / 10 };
      });

      // Prefer vendors within radius, but fall back to all approved vendors if none within radius
      const withinRadius = nearbyVendors.filter(v => v.distance <= Number(radius));
      if (withinRadius.length > 0) {
        nearbyVendors = withinRadius;
      }
    } else {
      nearbyVendors = nearbyVendors.map(v => ({ ...v, distance: 5 }));
    }

    if (nearbyVendors.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        message: 'No approved vendors found in your area.'
      });
    }

    const vendorIds = nearbyVendors.map(v => v._id);
    const vendorMap = new Map(nearbyVendors.map(v => [v._id.toString(), v]));

    // 3. Find matching equipment for these vendors
    const equipQuery = {
      vendorId: { $in: vendorIds },
      status: { $in: ['active', 'approved'] },
      categoryId: categoryId
    };

    if (implementId) {
      equipQuery.$or = [
        { 'implements.subCategoryId': implementId },
        { subCategoryIds: implementId }
      ];
    }

    const equipments = await VendorEquipment.find(equipQuery)
      .populate('categoryId', 'title slug homeIconUrl trackingType requiresDriver')
      .populate('implements.subCategoryId', 'title slug homeIconUrl')
      .lean();

    // 4. Check date boundaries for real availability
    const startOfDay = new Date(new Date(date).setHours(0, 0, 0, 0));
    const endOfDay = new Date(new Date(date).setHours(23, 59, 59, 999));

    const existingBookings = await Booking.find({
      vendorId: { $in: vendorIds },
      $or: [
        { scheduledDate: { $gte: startOfDay, $lte: endOfDay } },
        // a day-based rental that started earlier can still have the machine out on this date
        { rental_type: 'daily', fulfillmentMode: 'rental', estimatedDuration: { $gte: 1 }, scheduledDate: { $gte: new Date(startOfDay.getTime() - 62 * DAY_MS), $lt: startOfDay } }
      ],
      status: {
        $in: [
          BOOKING_STATUS.REQUESTED,
          BOOKING_STATUS.CONFIRMED,
          BOOKING_STATUS.ACCEPTED,
          BOOKING_STATUS.ASSIGNED,
          BOOKING_STATUS.JOURNEY_STARTED,
          BOOKING_STATUS.IN_PROGRESS,
          BOOKING_STATUS.WORK_DONE
        ]
      }
    }).select('vendorId equipmentId scheduledDate scheduledTime timeSlot rental_type fulfillmentMode estimatedDuration startedAt status bookingNumber').lean();

    const vendorBookingMap = new Map();
    existingBookings.forEach(b => {
      const vId = b.vendorId?.toString();
      if (vId) {
        if (!vendorBookingMap.has(vId)) vendorBookingMap.set(vId, []);
        vendorBookingMap.get(vId).push(b);
      }
    });

    // 5. Build Qualified Vendors List
    const qualifiedVendors = [];

    // Vendors' own live offers (approved, in date, not used up): the best one per machine is shown and priced in
    const offerSvc = require('../../services/vendorOfferService');
    const [offersByVendor, maxOfferPercent] = await Promise.all([
      offerSvc.liveOffersByVendor(vendorIds),
      offerSvc.getMaxOfferPercent()
    ]);
    const farmerId = req.user?._id || req.user?.id || null;

    for (const eq of equipments) {
      const vId = eq.vendorId?.toString();
      const vendor = vendorMap.get(vId);
      if (!vendor) continue;

      // Horsepower validation: strictly exclude if minHp or maxHp specified and horsepower is explicitly out of range
      const eqHp = Number(eq.horsepower || eq.hp || 0);
      if (minHp && eqHp > 0 && eqHp < Number(minHp)) continue;
      if (maxHp && eqHp > 0 && eqHp > Number(maxHp)) continue;

      // Implement validation & pricing
      let matchedImplement = null;
      let implementUnitRate = 0;
      if (implementId) {
        const foundImpl = (eq.implements || []).find(i => 
          (i.subCategoryId?._id || i.subCategoryId)?.toString() === implementId.toString()
        );
        const hasInSubCats = (eq.subCategoryIds || []).some(id =>
          (id?._id || id)?.toString() === implementId.toString()
        );

        if (foundImpl) {
          const implPriceObj = foundImpl.pricing?.[rental_type];
          implementUnitRate = (implPriceObj?.isEnabled && (implPriceObj.price > 0 || implPriceObj.perKmRate > 0))
            ? (implPriceObj.price || implPriceObj.perKmRate) : 0;
          matchedImplement = {
            _id: foundImpl.subCategoryId?._id || foundImpl.subCategoryId,
            title: foundImpl.subCategoryId?.title || 'Selected Implement',
            rate: implementUnitRate
          };
        } else if (hasInSubCats) {
          matchedImplement = {
            _id: implementId,
            title: 'Selected Implement',
            rate: 0
          };
        } else {
          continue; // Implement not compatible/attached
        }
      }

      // Pricing validation for requested rental_type (must be explicitly enabled and price > 0)
      let tractorUnitRate = 0;
      let eqDistancePricing = null; // this vendor's own per-km tier (falls back to the admin tier)
      if (rental_type === 'distance_based') {
        const distSvc = require('../../services/distanceTripService');
        const own = distSvc.vendorDistancePricing(eq, implementId);
        eqDistancePricing = own ? distSvc.pricingFromService({ distance_pricing: own }) : distancePricing;
        if (!eqDistancePricing) continue;
        tractorUnitRate = Number(eqDistancePricing.perKmRate) || Number(eqDistancePricing.baseCharge) || 0;
      } else {
        // Service listings on the "total" model: the attachment's rate is the job's rate. Otherwise machine + attachment add-on.
        const rates = require('../../services/attachmentPricing').unitRates(eq, implementId, rental_type);
        tractorUnitRate = rates.tractorUnitRate;
        implementUnitRate = rates.implementUnitRate;
      }
      if (tractorUnitRate <= 0) continue; // Not enabled or price <= 0

      // Real-time availability check using normalized interval overlap
      const vendorBookings = vendorBookingMap.get(vId) || [];
      let isAvailable = true;
      let conflictReason = null;

      for (const b of vendorBookings) {
        const isSameMachine = !b.equipmentId || b.equipmentId.toString() === eq._id.toString();
        if (!isSameMachine) continue;

        // A day-based rental keeps the machine for pickup + days x 24 h: compare real periods, not just the pickup day
        const bSpan = rentalSpan(b);
        if (bSpan) {
          const dayMs = appInstantMs(date, '00:00');
          if (dayMs !== null) {
            const reqStart = dayMs + reqInterval.startMinutes * 60000;
            const reqEnd = dayMs + reqInterval.endMinutes * 60000;
            if (bSpan.startMs < reqEnd && bSpan.endMs > reqStart) {
              isAvailable = false;
              conflictReason = 'On rent until ' + new Date(bSpan.endMs).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
              break;
            }
          }
          continue;
        }
        if (new Date(b.scheduledDate) < startOfDay) continue; // only here for being a rental that started earlier
        const bInterval = parseSlotInterval(b.timeSlot, b.scheduledTime, b.rental_type);
        if (isIntervalOverlapping(bInterval, reqInterval)) {
          isAvailable = false;
          conflictReason = bInterval.isFullDay
            ? 'Booked for full day on this date'
            : `Busy during ${bInterval.rawStart || 'slot'} - ${bInterval.rawEnd || ''}`;
          break;
        }
      }

      // Calculate totals with 100% synchronized pricing breakdown
      // Per-km: one tier covers machine + attachment; the quote is the minimum charge, the farmer's estimate is applied by the app
      const tractorTotal = eqDistancePricing ? Math.round(Number(eqDistancePricing.baseCharge) || 0) : Math.round(tractorUnitRate * multiplier);
      const implementTotal = eqDistancePricing ? 0 : Math.round(implementUnitRate * multiplier);
      const basePrice = tractorTotal + implementTotal;
      // the vendor's best offer on this machine (same pricing the booking uses); GST and the fee are on the price after it
      const best = offerSvc.bestOf(offersByVendor.get(vId) || [], { equipmentId: eq._id, servicePrice: basePrice, userId: farmerId, maxPercent: maxOfferPercent });
      const offerDiscount = best ? best.discount : 0;
      const discountedBase = Math.max(0, basePrice - offerDiscount);
      const tax = Math.round(discountedBase * (gstPercentage / 100));
      const platformFee = computePlatformFee(discountedBase, platformFeePercentage);
      const totalAmount = Math.round((discountedBase + tax + visitingCharges + platformFee) * 100) / 100;

      qualifiedVendors.push({
        vendor: {
          _id: vendor._id,
          name: vendor.name,
          businessName: vendor.businessName || vendor.name,
          phone: vendor.phone,
          rating: vendor.rating || 4.8,
          avatar: vendor.avatar || vendor.profilePhoto || null,
          distance: vendor.distance
        },
        equipment: {
          _id: eq._id,
          name: eq.name,
          modelNumber: eq.modelNumber || '',
          year: eq.year || null,
          horsepower: eqHp,
          images: eq.images || [],
          description: eq.description || ''
        },
        matchedImplement,
        pricing: {
          rental_type,
          multiplier,
          tractorUnitRate,
          tractorTotal,
          implementUnitRate: eqDistancePricing ? 0 : implementUnitRate,
          implementTotal,
          basePrice,
          discount: offerDiscount,
          discountedBase,
          offer: best ? {
            offerId: best.offer._id,
            title: best.offer.title,
            vendorName: vendor.businessName || vendor.name || null,
            description: best.offer.description || '',
            discountType: best.offer.discountType,
            discountValue: best.offer.discountValue,
            maxDiscountAmount: best.offer.maxDiscountAmount ?? null,
            minOrderAmount: best.offer.minOrderAmount || 0,
            validUntil: best.offer.validUntil || null,
            discount: offerDiscount
          } : null,
          ...(eqDistancePricing ? { distancePricing: eqDistancePricing, isEstimate: true } : {}),
          tax,
          gstPercentage,
          platformFee,
          platformFeePercentage,
          visitingCharges,
          totalAmount
        },
        isAvailable,
        conflictReason
      });
    }

    // Sort: available vendors first, then by distance ascending
    qualifiedVendors.sort((a, b) => {
      if (a.isAvailable !== b.isAvailable) return a.isAvailable ? -1 : 1;
      return (a.vendor.distance || 0) - (b.vendor.distance || 0);
    });

    res.status(200).json({
      success: true,
      count: qualifiedVendors.length,
      data: qualifiedVendors,
      jobDetails: {
        categoryTitle,
        date,
        timeSlot: reqInterval.rawStart && reqInterval.rawEnd ? `${reqInterval.rawStart} - ${reqInterval.rawEnd}` : (timeSlot || 'Any Time'),
        rental_type,
        multiplier,
        visitingCharges,
        gstPercentage,
        platformFeePercentage
      }
    });
  } catch (error) {
    console.error('Find qualified vendors error:', error);
    res.status(500).json({ success: false, message: 'Failed to search qualified vendors' });
  }
};

/**
 * GET /api/public/equipment/implement-distance-pricing?implementId=&categoryId=
 * Tells the booking screen whether an attachment (e.g. Trolley) can be booked per km, and at what tier.
 */
exports.getImplementDistancePricing = async (req, res) => {
  try {
    const { implementId, categoryId } = req.query;
    let found = await require('../../services/distanceTripService').resolveImplementDistancePricing(implementId, categoryId);

    // Check if any vendor has configured distance pricing for this implement
    if (!found && implementId) {
      const VendorEquipment = require('../../models/VendorEquipment');
      const vendorEq = await VendorEquipment.findOne({
        'implements.subCategoryId': implementId,
        'implements.pricing.distance_based.isEnabled': true
      }).select('implements').lean();
      if (vendorEq) {
        const imp = (vendorEq.implements || []).find(i => String(i.subCategoryId) === String(implementId));
        const vdp = imp?.pricing?.distance_based;
        if (vdp && (Number(vdp.perKmRate || vdp.price) > 0 || Number(vdp.baseCharge) > 0)) {
          found = {
            baseKm: Number(vdp.baseKm) || 0,
            baseCharge: Number(vdp.baseCharge) || 0,
            perKmRate: Number(vdp.perKmRate || vdp.price) || 0
          };
        }
      }
    }

    // Default fallback for Trolley / Trailer implements
    if (!found && implementId) {
      const Category = require('../../models/Category');
      const impl = await Category.findById(implementId).select('title').lean();
      if (impl && (/trailer|trolley|ट्राली|ट्रॉली/i).test(impl.title)) {
        found = {
          baseKm: 0,
          baseCharge: 0,
          perKmRate: 25
        };
      }
    }

    res.status(200).json({
      success: true,
      data: found ? { baseKm: found.baseKm, baseCharge: found.baseCharge, perKmRate: found.perKmRate } : null
    });
  } catch (error) {
    console.error('Implement distance pricing error:', error);
    res.status(500).json({ success: false, message: 'Failed to load distance pricing' });
  }
};
