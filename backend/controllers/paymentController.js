const Payment = require('../models/Payment');
const PaymentTransaction = require('../models/PaymentTransaction');
const CollectionPeriod = require('../models/CollectionPeriod');
const Member = require('../models/Member');
const User = require('../models/User');
const ActivityLog = require('../models/ActivityLog');

// Helper to get per-date amount config (each date has its own independent amount)
const getDateAmountConfig = (period, dateNum) => {
  if (!period) return { basicAmountPaise: 0, bonusPaise: 0, actualAmountPaise: 0 };
  const dateKey = String(dateNum);
  const dateCfg = period.dateAmounts && typeof period.dateAmounts.get === 'function'
    ? period.dateAmounts.get(dateKey)
    : (period.dateAmounts ? period.dateAmounts[dateKey] : null);
  if (dateCfg) {
    return {
      basicAmountPaise: dateCfg.basicAmountPaise || 0,
      bonusPaise: dateCfg.bonusPaise || 0,
      actualAmountPaise: dateCfg.actualAmountPaise || 0
    };
  }
  // If no per-date config exists yet, default to 0 (do not leak another date's amount)
  const hasAnyDateCfg = period.dateAmounts && (
    typeof period.dateAmounts.size === 'number' ? period.dateAmounts.size > 0 : Object.keys(period.dateAmounts).length > 0
  );
  if (hasAnyDateCfg) {
    return { basicAmountPaise: 0, bonusPaise: 0, actualAmountPaise: 0 };
  }
  return {
    basicAmountPaise: period.basicAmountPaise || 0,
    bonusPaise: period.bonusPaise || 0,
    actualAmountPaise: period.actualAmountPaise || 0
  };
};

// Helper to get or initialize a collection period
const getOrInitPeriod = async (month, year, userId) => {
  let period = await CollectionPeriod.findOne({ month, year });

  if (!period) {
    period = await CollectionPeriod.create({
      month,
      year,
      collectionDates: [],
      basicAmountPaise: 0, // No default — must be configured explicitly
      bonusPaise: 0,
      actualAmountPaise: 0, // No default — must be configured explicitly
      createdBy: userId
    });
  }
  return period;
};

// Get all payments for a specific collection date and month
const getCollectionPayments = async (req, res) => {
  try {
    const { month, year, date, search, status } = req.query;
    if (!month || !year || !date) {
      return res.status(400).json({ success: false, message: 'Month, year, and collection date are required.' });
    }
    const monthNum = parseInt(month, 10);
    const yearNum = parseInt(year, 10);
    const dateNum = parseInt(date, 10);

    const period = await getOrInitPeriod(monthNum, yearNum, req.user._id);
    const dateCfg = getDateAmountConfig(period, dateNum);
    const allActiveMembers = await Member.find({ isActive: true }).sort({ memberId: 1 }).lean();
    const membersAssignedToDate = allActiveMembers.filter(m => {
      const dates = m.assignedDates;
      if (!dates || dates.length === 0) return true;
      return dates.includes(dateNum);
    });

    // 1. Fetch previous period ONCE outside loop
    let prevMonthNum = monthNum - 1;
    let prevYearNum = yearNum;
    if (prevMonthNum < 1) {
      prevMonthNum = 12;
      prevYearNum = yearNum - 1;
    }
    const prevPeriod = await CollectionPeriod.findOne({ month: prevMonthNum, year: prevYearNum }).lean();

    // 2. Fetch all previous payments for all members (not filtered by dateNum)
    const prevPaymentsMap = new Map();
    if (prevPeriod) {
      const prevPayments = await Payment.find({
        collectionPeriodId: prevPeriod._id
      }).lean();
      prevPayments.forEach(p => {
        // Key by memberId only - each member has one payment per period per their assigned date
        prevPaymentsMap.set(p.memberId.toString(), p);
      });
    }

    // 3. Fetch all existing payments for this period & date in ONE query
    const existingPayments = await Payment.find({
      collectionPeriodId: period._id,
      collectionDate: dateNum
    });
    const existingPaymentsMap = new Map();
    existingPayments.forEach(p => {
      existingPaymentsMap.set(p.memberId.toString(), p);
    });

    // Check if date is configured or has members assigned to it
    const hasMembersOnDate = membersAssignedToDate.length > 0;
    const isDateConfigured = (period.collectionDates && period.collectionDates.includes(dateNum)) || hasMembersOnDate;

    // If date has members assigned to it, ensure it is added to this period's collectionDates so it stays configured
    if (hasMembersOnDate && (!period.collectionDates || !period.collectionDates.includes(dateNum))) {
      period.collectionDates = Array.from(new Set([...(period.collectionDates || []), dateNum])).sort((a, b) => a - b);
      await period.save();
    }

    // If this date is NOT configured in this period and has no existing payments and no assigned members:
    // Return empty result with notConfigured flag.
    if (!isDateConfigured && existingPayments.length === 0) {
      return res.status(200).json({
        success: true,
        notConfigured: true,
        message: `Chitti for ${dateNum}th was not started or active in ${monthNum}/${yearNum}.`,
        period: {
          id: period._id,
          month: period.month,
          year: period.year,
          basicAmountRupees: period.basicAmountRupees !== undefined ? period.basicAmountRupees : 0,
          bonusRupees: period.bonusRupees !== undefined ? period.bonusRupees : 0,
          actualAmountRupees: period.actualAmountRupees || 0,
          collectionDates: period.collectionDates || []
        },
        collectionDate: dateNum,
        summary: {
          totalMembers: 0,
          actualAmountRupees: period.actualAmountRupees || 0,
          totalExpectedRupees: 0,
          totalCollectedRupees: 0,
          totalBalanceRupees: 0,
          paidCount: 0,
          partialCount: 0,
          notPaidCount: 0
        },
        count: 0,
        memberPendingMap: {},
        payments: []
      });
    }

    const newPaymentsToInsert = [];
    const bulkUpdates = [];
    const memberPendingMap = {};

    for (const member of membersAssignedToDate) {
      const mIdStr = member._id.toString();

      // Check joining/creation date:
      // Members never have retroactive debts generated for periods before they joined!
      const memberCreated = member.createdAt ? new Date(member.createdAt) : null;
      const isBeforeJoinPeriod = memberCreated && (
        (yearNum < memberCreated.getFullYear()) ||
        (yearNum === memberCreated.getFullYear() && monthNum < (memberCreated.getMonth() + 1))
      );

      let carryForwardPaise = 0;
      const existing = existingPaymentsMap.get(mIdStr);
      const chittiCount = member.chittiCount || 1;

      if (existing && existing.manualPendingPaise !== null && existing.manualPendingPaise !== undefined) {
        carryForwardPaise = existing.manualPendingPaise;
      } else if (!isBeforeJoinPeriod && prevPeriod && prevPaymentsMap.has(mIdStr)) {
        const prevPayment = prevPaymentsMap.get(mIdStr);
        const isPrevPaid = prevPayment.status === 'PAID' || prevPayment.totalPaidPaise >= prevPayment.actualAmountPaise;
        if (!isPrevPaid) {
          const bal = Math.max(0, prevPayment.actualAmountPaise - prevPayment.totalPaidPaise);
          if (bal > 0) {
            carryForwardPaise = bal;
          }
        }
      } else if (member.initialPendingPaise && member.initialPendingPaise > 0) {
        // Opening / prior debt from before joining or starting the system
        carryForwardPaise = member.initialPendingPaise;
      }

      memberPendingMap[mIdStr] = carryForwardPaise / 100;

      const correctActualPaise = (dateCfg.actualAmountPaise * chittiCount) + carryForwardPaise;

      if (!existing && isDateConfigured) {
        newPaymentsToInsert.push({
          memberId: member._id,
          collectionPeriodId: period._id,
          collectionDate: dateNum,
          actualAmountPaise: correctActualPaise,
          chittiCount: chittiCount,
          manualPendingPaise: (existing && existing.manualPendingPaise !== null) ? existing.manualPendingPaise : (carryForwardPaise > 0 && !prevPeriod ? carryForwardPaise : null),
          totalPaidPaise: 0,
          status: 'NOT_PAID',
          lastUpdatedByName: 'System'
        });
      } else if (existing && existing.actualAmountPaise !== correctActualPaise) {
        existing.actualAmountPaise = correctActualPaise;
        existing.recalculateStatus();
        bulkUpdates.push(existing.save());
      }
    }

    if (newPaymentsToInsert.length > 0) {
      await Payment.insertMany(newPaymentsToInsert);
    }
    if (bulkUpdates.length > 0) {
      await Promise.all(bulkUpdates);
    }

    let query = { collectionPeriodId: period._id, collectionDate: dateNum };
    if (status && status !== 'ALL') {
      query.status = status;
    }

    let payments = await Payment.find(query)
      .populate('memberId', 'name phoneNumber memberId assignedDates isActive isStarred starCount createdAt chittiCount')
      .populate('lastUpdatedBy', 'username displayName')
      .sort({ createdAt: 1 });

    // Filter by assigned date (safety)
    payments = payments.filter(p => {
      if (!p.memberId || !p.memberId.isActive) return false;
      const dates = p.memberId.assignedDates;
      if (!dates || dates.length === 0) return true;
      return dates.includes(dateNum);
    });

    // Search filter
    if (search && search.trim()) {
      const term = search.trim().toLowerCase();
      payments = payments.filter(p => {
        const nameMatch = p.memberId.name?.toLowerCase().includes(term);
        const phoneMatch = p.memberId.phoneNumber?.includes(term);
        const idMatch = p.memberId.memberId?.toLowerCase().includes(term);
        return nameMatch || phoneMatch || idMatch;
      });
    }

    // Sort by member's memberId string (M-001, M-002, etc.) to preserve consistent order
    payments.sort((a, b) => {
      const aId = a.memberId?.memberId || '';
      const bId = b.memberId?.memberId || '';
      return aId.localeCompare(bId, undefined, { numeric: true });
    });

    const totalMembers = membersAssignedToDate.length;
    const actualAmountRupees = dateCfg.actualAmountPaise / 100;
    const totalExpectedRupees = totalMembers * actualAmountRupees;

    let totalCollectedPaise = 0;
    let paidCount = 0;
    let partialCount = 0;
    let notPaidCount = 0;

    const allDatePayments = await Payment.find({
      collectionPeriodId: period._id,
      collectionDate: dateNum
    }).populate('memberId', 'assignedDates isActive');

    const relevantDatePayments = allDatePayments.filter(p => {
      if (!p.memberId || !p.memberId.isActive) return false;
      const dates = p.memberId.assignedDates;
      if (!dates || dates.length === 0) return true;
      return dates.includes(dateNum);
    });

    relevantDatePayments.forEach(p => {
      totalCollectedPaise += p.totalPaidPaise;
      if (p.status === 'PAID') paidCount++;
      else if (p.status === 'PARTIAL') partialCount++;
      else notPaidCount++;
    });

    const totalCollectedRupees = totalCollectedPaise / 100;
    const totalBalanceRupees = Math.max(0, totalExpectedRupees - totalCollectedRupees);

    return res.status(200).json({
      success: true,
      period: {
        id: period._id,
        month: period.month,
        year: period.year,
        basicAmountRupees: dateCfg.basicAmountPaise / 100,
        bonusRupees: dateCfg.bonusPaise / 100,
        actualAmountRupees,
        collectionDates: period.collectionDates
      },
      collectionDate: dateNum,
      summary: {
        totalMembers,
        actualAmountRupees,
        totalExpectedRupees,
        totalCollectedRupees,
        totalBalanceRupees,
        paidCount,
        partialCount,
        notPaidCount
      },
      count: payments.length,
      memberPendingMap,
      payments
    });
  } catch (error) {
    console.error('getCollectionPayments error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Server error retrieving payments.' });
  }
};

// Add a payment transaction / installment (with advance carried forward to next month)
const addPaymentTransaction = async (req, res) => {
  try {
    const { amount, transactionType, notes } = req.body;
    const payment = await Payment.findById(req.params.id)
      .populate('memberId', 'name memberId assignedDates isStarred')
      .populate('collectionPeriodId');
    // After fetching, also determine previous period info for potential pending clearance
    const curPeriod = payment.collectionPeriodId;
    const curMonth = curPeriod ? curPeriod.month : null;
    const curYear = curPeriod ? curPeriod.year : null;
    let prevPeriodInfo = null;
    if (curMonth && curYear) {
      let prevMonthNum = curMonth - 1;
      let prevYearNum = curYear;
      if (prevMonthNum < 1) {
        prevMonthNum = 12;
        prevYearNum = curYear - 1;
      }
      prevPeriodInfo = await CollectionPeriod.findOne({ month: prevMonthNum, year: prevYearNum });
    }

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found.' });
    }

    const amountNum = parseFloat(amount);
    if (isNaN(amountNum) || amountNum <= 0) {
      return res.status(400).json({ success: false, message: 'Payment amount must be a positive number.' });
    }

    const totalAmountPaise = Math.round(amountNum * 100);
    const currentBalancePaise = Math.max(0, payment.actualAmountPaise - payment.totalPaidPaise);

    let appliedToCurrentPaise = 0;
    let excessPaise = 0;

    if (totalAmountPaise > currentBalancePaise) {
      appliedToCurrentPaise = currentBalancePaise;
      excessPaise = totalAmountPaise - currentBalancePaise;
    } else {
      appliedToCurrentPaise = totalAmountPaise;
    }

    let transaction = null;

    if (appliedToCurrentPaise > 0) {
      const previousValues = {
        totalPaidRupees: payment.totalPaidRupees,
        balanceRupees: payment.balanceRupees,
        status: payment.status
      };

      transaction = await PaymentTransaction.create({
        paymentId: payment._id,
        amountPaise: appliedToCurrentPaise,
        transactionType:
          transactionType ||
          (appliedToCurrentPaise === currentBalancePaise ? 'FULL_PAYMENT' : 'INSTALLMENT'),
        enteredBy: req.user._id,
        enteredByName: req.user.displayName,
        notes:
          notes?.trim() ??
          (excessPaise > 0
            ? `Cleared current month collection. Excess ₹${(excessPaise / 100).toLocaleString('en-IN')} carried forward.`
            : '')
      });

      payment.totalPaidPaise += appliedToCurrentPaise;
      payment.recalculateStatus();
      payment.lastUpdatedBy = req.user._id;
      payment.lastUpdatedByName = req.user.displayName;
      await payment.save();

      await ActivityLog.create({
        userId: req.user._id,
        username: req.user.username,
        action: 'PAYMENT_RECORDED',
        entityType: 'Payment',
        entityId: payment._id,
        previousValues,
        newValues: {
          member: payment.memberId?.name,
          addedAmountRupees: appliedToCurrentPaise / 100,
          totalPaidRupees: payment.totalPaidRupees,
          remainingBalanceRupees: payment.balanceRupees,
          status: payment.status,
          enteredByName: req.user.displayName
        }
      });
    }

    // ─── Retroactively clear previous‑month pending balance ────────────────────
    // If this payment fully paid the current balance (which may include carry‑forward
    // from the previous month), mark the previous month's matching payment as PAID
    // so the September view also reflects ₹0 balance.
    if (payment.status === 'PAID' && prevPeriodInfo) {
      try {
        const prevPaymentRecord = await Payment.findOne({
          memberId: payment.memberId._id,
          collectionPeriodId: prevPeriodInfo._id,
          collectionDate: payment.collectionDate
        });
        if (prevPaymentRecord && prevPaymentRecord.balancePaise > 0) {
          // Mark the previous month payment as fully paid by setting totalPaidPaise = actualAmountPaise
          prevPaymentRecord.totalPaidPaise = prevPaymentRecord.actualAmountPaise;
          prevPaymentRecord.recalculateStatus();
          prevPaymentRecord.lastUpdatedBy = req.user._id;
          prevPaymentRecord.lastUpdatedByName = req.user.displayName;
          await prevPaymentRecord.save();

          // Log the retroactive clearance
          await ActivityLog.create({
            userId: req.user._id,
            username: req.user.username,
            action: 'PAYMENT_RECORDED',
            entityType: 'Payment',
            entityId: prevPaymentRecord._id,
            previousValues: { status: 'PARTIAL' },
            newValues: {
              member: payment.memberId?.name,
              note: `Previous month pending cleared via current month payment`,
              status: 'PAID',
              enteredByName: req.user.displayName
            }
          });
        }
      } catch (prevErr) {
        console.error('Could not update previous month payment record:', prevErr);
        // Non-fatal: don't fail the entire request
      }
    }
    // ───────────────────────────────────────────────────────────────────────────

    let advanceDetails = null;
    if (excessPaise > 0) {
      const advCurPeriod = payment.collectionPeriodId;
      const advCurMonth = advCurPeriod ? advCurPeriod.month : 10;
      const advCurYear = advCurPeriod ? advCurPeriod.year : 2026;

      const nextMonth = advCurMonth === 12 ? 1 : advCurMonth + 1;
      const nextYear = advCurMonth === 12 ? advCurYear + 1 : advCurYear;

      const nextPeriod = await getOrInitPeriod(nextMonth, nextYear, req.user._id);
      const targetDate = payment.collectionDate;

      let nextPayment = await Payment.findOne({
        memberId: payment.memberId._id,
        collectionPeriodId: nextPeriod._id,
        collectionDate: targetDate
      });

      if (!nextPayment) {
        nextPayment = await Payment.create({
          memberId: payment.memberId._id,
          collectionPeriodId: nextPeriod._id,
          collectionDate: targetDate,
          actualAmountPaise: nextPeriod.actualAmountPaise,
          totalPaidPaise: 0,
          status: 'NOT_PAID',
          lastUpdatedByName: req.user.displayName
        });
      }

      await PaymentTransaction.create({
        paymentId: nextPayment._id,
        amountPaise: excessPaise,
        transactionType: 'INSTALLMENT',
        enteredBy: req.user._id,
        enteredByName: req.user.displayName,
        notes: `Advance payment carried forward from ${advCurMonth}/${advCurYear} (Date: ${payment.collectionDate}th)`
      });

      nextPayment.totalPaidPaise += excessPaise;
      nextPayment.recalculateStatus();
      nextPayment.lastUpdatedBy = req.user._id;
      nextPayment.lastUpdatedByName = req.user.displayName;
      await nextPayment.save();

      await ActivityLog.create({
        userId: req.user._id,
        username: req.user.username,
        action: 'ADVANCE_PAYMENT_CREDITED',
        entityType: 'Payment',
        entityId: nextPayment._id,
        previousValues: null,
        newValues: {
          member: payment.memberId?.name,
          advanceCreditedRupees: excessPaise / 100,
          creditedToPeriod: `${nextMonth}/${nextYear} (${targetDate}th)`,
          nextMonthTotalPaidRupees: nextPayment.totalPaidRupees,
          enteredByName: req.user.displayName
        }
      });

      advanceDetails = {
        nextMonth,
        nextYear,
        targetDate,
        excessRupees: excessPaise / 100
      };
    }

    const successMsg = advanceDetails
      ? `Payment of ₹${amountNum.toLocaleString('en-IN')} received for ${payment.memberId?.name}: ₹${(
          appliedToCurrentPaise / 100
        ).toLocaleString('en-IN')} cleared current month, and ₹${advanceDetails.excessRupees.toLocaleString(
          'en-IN'
        )} advance was credited to next month (${advanceDetails.nextMonth}/${advanceDetails.nextYear}).`
      : `Payment of ₹${amountNum.toLocaleString('en-IN')} recorded successfully for ${payment.memberId?.name}.`;

    return res.status(200).json({
      success: true,
      message: successMsg,
      payment,
      transaction,
      advanceDetails
    });
  } catch (error) {
    console.error('addPaymentTransaction error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Server error recording payment.' });
  }
};

// Get single payment details with transaction history
const getPaymentDetails = async (req, res) => {
  try {
    const payment = await Payment.findById(req.params.id)
      .populate('memberId', 'name phoneNumber memberId assignedDates isStarred')
      .populate('collectionPeriodId')
      .populate('lastUpdatedBy', 'displayName username');

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found.' });
    }

    const transactions = await PaymentTransaction.find({ paymentId: payment._id })
      .sort({ createdAt: -1 })
      .populate('enteredBy', 'displayName username');

    return res.status(200).json({ success: true, payment, transactions });
  } catch (error) {
    console.error('getPaymentDetails error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Server error retrieving payment details.' });
  }
};

// Get overview summary for main dashboard across all dates in month
const getDashboardSummary = async (req, res) => {
  try {
    const { month, year } = req.query;
    const now = new Date();
    const monthNum = parseInt(month, 10) || now.getMonth() + 1;
    const yearNum = parseInt(year, 10) || now.getFullYear();

    const period = await getOrInitPeriod(monthNum, yearNum, req.user._id);
    const activeMembers = await Member.find({ isActive: true });

    // Derive active member dates: active chitti dates that members are assigned to
    const memberDates = Array.from(new Set(activeMembers.flatMap(m => m.assignedDates || []))).filter(Boolean).sort((a, b) => a - b);
    
    // Automatically make memberDates available across future/all collection periods (20-21+ months)
    let collectionDates = Array.from(new Set([...(period.collectionDates || []), ...memberDates])).sort((a, b) => a - b);
    if ((!period.collectionDates || period.collectionDates.length === 0) && memberDates.length > 0) {
      period.collectionDates = collectionDates;
      await period.save();
    }
    const actualAmountRupees = period.actualAmountRupees || period.actualAmountPaise / 100;

    const allPeriodPayments = await Payment.find({ collectionPeriodId: period._id }).populate('memberId', 'assignedDates isActive');

    let totalCollectedMonthPaise = 0;
    let totalExpectedMonthRupees = 0;
    const dateStats = {};

    collectionDates.forEach(d => {
      const membersOnDate = activeMembers.filter(m => {
        const dates = m.assignedDates;
        if (!dates || dates.length === 0) return true;
        return dates.includes(d);
      });
      const count = membersOnDate.length;
      const expected = count * actualAmountRupees;
      totalExpectedMonthRupees += expected;
      dateStats[d] = {
        members: [],
        date: d,
        assignedMemberCount: count,
        expectedRupees: expected,
        collectedRupees: 0,
        balanceRupees: expected,
        paidCount: 0,
        partialCount: 0,
        notPaidCount: count
      };
    });

    // Determine previous month period and pending map (for carry-forward)
    let prevMonthNum = monthNum - 1;
    let prevYearNum = yearNum;
    if (prevMonthNum < 1) {
      prevMonthNum = 12;
      prevYearNum = yearNum - 1;
    }
    const prevPeriod = await CollectionPeriod.findOne({ month: prevMonthNum, year: prevYearNum });
    const prevBaseActualRupees = prevPeriod ? (prevPeriod.actualAmountRupees || prevPeriod.actualAmountPaise / 100) : 0;
    const prevPendingMap = {};
    const prevDataByMemberAndDate = {};

    if (prevPeriod) {
      const prevPayments = await Payment.find({ collectionPeriodId: prevPeriod._id }).populate('memberId', 'assignedDates isActive createdAt');
      const prevPaymentIds = prevPayments.map(p => p._id);
      const prevTransactions = prevPaymentIds.length > 0
        ? await PaymentTransaction.find({ paymentId: { $in: prevPaymentIds } }).sort({ createdAt: 1 })
        : [];

      prevPayments.forEach(p => {
        if (!p.memberId) return;

        // Check joining date: members who joined after previous period never have debt from it!
        const memberCreated = p.memberId.createdAt ? new Date(p.memberId.createdAt) : null;
        const isJoinedAfterPrev = memberCreated && (
          (prevYearNum < memberCreated.getFullYear()) ||
          (prevYearNum === memberCreated.getFullYear() && prevMonthNum < (memberCreated.getMonth() + 1))
        );

        const key = `${p.memberId._id}-${p.collectionDate}`;
        if (isJoinedAfterPrev) {
          prevDataByMemberAndDate[key] = {
            prevEntries: [],
            initialPendingRupees: 0
          };
          return;
        }

        const txs = prevTransactions.filter(t => t.paymentId.toString() === p._id.toString());

        let paidInPrev = 0;
        const prevEntries = [];

        if (txs.length > 0) {
          let runningPaid = 0;
          txs.forEach(tx => {
            const amt = tx.amountPaise / 100;
            runningPaid += amt;
            const bal = Math.max(0, prevBaseActualRupees - runningPaid);
            prevEntries.push({
              month: prevMonthNum,
              year: prevYearNum,
              collectionDate: p.collectionDate,
              amountPaidRupees: amt,
              balanceRupees: bal,
              status: bal === 0 ? 'PAID' : 'PARTIAL'
            });
          });
          paidInPrev = runningPaid;
        } else if (p.totalPaidPaise > 0) {
          const amt = p.totalPaidPaise / 100;
          paidInPrev = amt;
          const bal = Math.max(0, prevBaseActualRupees - amt);
          prevEntries.push({
            month: prevMonthNum,
            year: prevYearNum,
            collectionDate: p.collectionDate,
            amountPaidRupees: amt,
            balanceRupees: bal,
            status: bal === 0 ? 'PAID' : 'PARTIAL'
          });
        } else {
          paidInPrev = 0;
          prevEntries.push({
            month: prevMonthNum,
            year: prevYearNum,
            collectionDate: p.collectionDate,
            amountPaidRupees: 0,
            balanceRupees: prevBaseActualRupees,
            status: 'NOT_PAID'
          });
        }

        const isPrevPaid = p.status === 'PAID' || p.totalPaidPaise >= p.actualAmountPaise;
        const initialPendingRupees = isPrevPaid
          ? 0
          : Math.max(0, (p.actualAmountPaise - p.totalPaidPaise) / 100);
        if (initialPendingRupees > 0) {
          prevPendingMap[key] = Math.round(initialPendingRupees * 100);
        }

        prevDataByMemberAndDate[key] = {
          prevEntries,
          initialPendingRupees
        };
      });
    }

    // Compute previous month summary for reference (reuse prevPayments and activeMembers)
    let previousMonth = null;
    if (prevPeriod) {
      const prevPaymentsList = await Payment.find({ collectionPeriodId: prevPeriod._id });
      let prevTotalCollectedPaise = 0;
      prevPaymentsList.forEach(p => { prevTotalCollectedPaise += p.totalPaidPaise; });
      const prevTotalCollectedRupees = prevTotalCollectedPaise / 100;
      const prevActualAmountRupees = prevPeriod.actualAmountRupees || prevPeriod.actualAmountPaise / 100;
      const prevTotalExpected = activeMembers.length * prevActualAmountRupees;
      const prevOutstanding = Math.max(0, prevTotalExpected - prevTotalCollectedRupees);
      previousMonth = {
        month: prevPeriod.month,
        year: prevPeriod.year,
        totalMembers: activeMembers.length,
        totalExpectedCollection: prevTotalExpected,
        totalAmountCollected: prevTotalCollectedRupees,
        totalOutstandingBalance: prevOutstanding
      };
    }
    const activePeriodPayments = allPeriodPayments.filter(p => {
      if (!p.memberId || !p.memberId.isActive) return false;
      const dates = p.memberId.assignedDates;
      if (!dates || dates.length === 0) return true;
      return dates.includes(p.collectionDate);
    });

    activePeriodPayments.forEach(p => {
      totalCollectedMonthPaise += p.totalPaidPaise;
      const d = p.collectionDate;
      if (dateStats[d]) {
        const paidRupees = p.totalPaidPaise / 100;
        dateStats[d].collectedRupees += paidRupees;
        dateStats[d].balanceRupees = Math.max(0, dateStats[d].expectedRupees - dateStats[d].collectedRupees);
        if (p.status === 'PAID') {
          dateStats[d].paidCount++;
          dateStats[d].notPaidCount = Math.max(0, dateStats[d].notPaidCount - 1);
        } else if (p.status === 'PARTIAL') {
          dateStats[d].partialCount++;
          dateStats[d].notPaidCount = Math.max(0, dateStats[d].notPaidCount - 1);
        }

        const key = `${p.memberId._id}-${p.collectionDate}`;
        const prevInfo = prevDataByMemberAndDate[key] || { prevEntries: [], initialPendingRupees: 0 };
        const initialPendingRupees = prevInfo.initialPendingRupees || 0;
        const previousPendingRupees = initialPendingRupees;
        const payableRupees = actualAmountRupees + previousPendingRupees;
        const totalPaidCurrentPeriod = p.totalPaidPaise / 100;

        // How much of current month's payment cleared the previous month's pending debt?
        const clearedPendingRupees = initialPendingRupees > 0 ? Math.min(totalPaidCurrentPeriod, initialPendingRupees) : 0;
        const remainingPrevPendingRupees = Math.max(0, initialPendingRupees - clearedPendingRupees);

        const paymentHistory = [...prevInfo.prevEntries];

        // If there was a pending amount from previous month and it got cleared (either partially or fully) in current month:
        if (initialPendingRupees > 0 && clearedPendingRupees > 0) {
          paymentHistory.push({
            month: prevMonthNum,
            year: prevYearNum,
            collectionDate: p.collectionDate,
            amountPaidRupees: clearedPendingRupees,
            balanceRupees: remainingPrevPendingRupees,
            status: remainingPrevPendingRupees === 0 ? 'PAID' : 'PARTIAL'
          });
        }

        // Current month's own payment:
        const currentMonthPaidRupees = Math.max(0, totalPaidCurrentPeriod - initialPendingRupees);
        const currentMonthBalanceRupees = Math.max(0, actualAmountRupees - currentMonthPaidRupees);
        const currentMonthStatus = currentMonthBalanceRupees === 0 ? 'PAID' : (currentMonthPaidRupees > 0 ? 'PARTIAL' : 'NOT_PAID');

        paymentHistory.push({
          month: monthNum,
          year: yearNum,
          collectionDate: p.collectionDate,
          amountPaidRupees: currentMonthPaidRupees,
          balanceRupees: currentMonthBalanceRupees,
          status: currentMonthStatus
        });

        dateStats[d].members.push({
          memberId: p.memberId._id,
          payableRupees,
          previousPendingRupees,
          actualAmountRupees,
          balanceRupees: p.balanceRupees !== undefined ? p.balanceRupees : Math.max(0, (p.actualAmountPaise - p.totalPaidPaise) / 100),
          paymentHistory
        });
      }
    });

    const totalCollectedMonthRupees = totalCollectedMonthPaise / 100;
    const totalOutstandingMonthRupees = Math.max(0, totalExpectedMonthRupees - totalCollectedMonthRupees);

    return res.status(200).json({
      success: true,
      period: { id: period._id, month: period.month, year: period.year, actualAmountRupees, collectionDates },
      summary: {
        totalMembers: activeMembers.length,
        totalExpectedCollection: totalExpectedMonthRupees,
        totalAmountCollected: totalCollectedMonthRupees,
        totalOutstandingBalance: totalOutstandingMonthRupees
      },
      previousMonth,
      datesBreakdown: Object.values(dateStats)
    });
  } catch (error) {
    console.error('getDashboardSummary error:', error);
    return res.status(500).json({ success: false, message: 'Server error retrieving dashboard summary.' });
  }
};

// Get comprehensive payment history / statement for a member from starting till now
const getMemberStatement = async (req, res) => {
  try {
    const { memberId } = req.params;
    const { date } = req.query;

    const member = await Member.findById(memberId);
    if (!member) {
      return res.status(404).json({ success: false, message: 'Member not found.' });
    }

    // Query all payments for this member
    const paymentQuery = { memberId };
    if (date) {
      paymentQuery.collectionDate = parseInt(date, 10);
    }
    const payments = await Payment.find(paymentQuery).populate('collectionPeriodId');

    // Sort payments chronologically by period year, period month, collectionDate
    payments.sort((a, b) => {
      const yearA = a.collectionPeriodId?.year || 0;
      const yearB = b.collectionPeriodId?.year || 0;
      if (yearA !== yearB) return yearA - yearB;
      const monthA = a.collectionPeriodId?.month || 0;
      const monthB = b.collectionPeriodId?.month || 0;
      if (monthA !== monthB) return monthA - monthB;
      return a.collectionDate - b.collectionDate;
    });

    const paymentIds = payments.map(p => p._id);
    const transactions = await PaymentTransaction.find({ paymentId: { $in: paymentIds } })
      .populate('enteredBy', 'displayName username')
      .sort({ createdAt: 1 });

    let runningPendingRupees = (member.initialPendingPaise || 0) / 100;
    const statement = [];

    // Loop through each payment record in chronological order
    for (const p of payments) {
      const period = p.collectionPeriodId;
      if (!period) continue;

      const baseActualRupees = period.actualAmountRupees || period.actualAmountPaise / 100;
      const pTxs = transactions.filter(t => t.paymentId.toString() === p._id.toString());
      let currentPendingBefore = runningPendingRupees;
      if (p.manualPendingPaise !== null && p.manualPendingPaise !== undefined) {
        currentPendingBefore = p.manualPendingPaise / 100;
      }
      let currentTotalDue = currentPendingBefore + baseActualRupees;

      if (pTxs.length > 0) {
        pTxs.forEach(tx => {
          const paidAmt = tx.amountPaise / 100;
          const rem = Math.max(0, currentTotalDue - paidAmt);
          statement.push({
            period: `${period.month}/${period.year}`,
            collectionDate: p.collectionDate,
            dateOfPay: tx.createdAt,
            pendingAmount: currentPendingBefore,
            actualAmount: baseActualRupees,
            totalDue: currentTotalDue,
            paidAmount: paidAmt,
            remainingAmount: rem,
            note: tx.notes || tx.transactionType || 'INSTALLMENT',
            enteredByName: tx.enteredByName || 'System'
          });
          // For subsequent transactions in the same month:
          // The pending carry-forward has been accounted for, so pending is 0 and total due becomes previous remaining
          currentPendingBefore = 0;
          currentTotalDue = rem;
          runningPendingRupees = rem;
        });
      } else {
        // No transactions made yet in this month
        const rem = currentTotalDue;
        // Skip empty/unconfigured months (where actualAmount is 0 and no payment was recorded)
        if (baseActualRupees > 0) {
          statement.push({
            period: `${period.month}/${period.year}`,
            collectionDate: p.collectionDate,
            dateOfPay: p.createdAt,
            pendingAmount: currentPendingBefore,
            actualAmount: baseActualRupees,
            totalDue: currentTotalDue,
            paidAmount: 0,
            remainingAmount: rem,
            note: 'No payment recorded',
            enteredByName: p.lastUpdatedByName || 'System'
          });
        }
        runningPendingRupees = rem;
      }
    }

    return res.status(200).json({
      success: true,
      member: {
        id: member._id,
        name: member.name,
        memberId: member.memberId,
        phoneNumber: member.phoneNumber,
        assignedDates: member.assignedDates
      },
      collectionDate: date ? parseInt(date, 10) : null,
      statement
    });
  } catch (error) {
    console.error('getMemberStatement error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Server error retrieving member statement.' });
  }
};

// Undo the last payment transaction for a payment record
const undoLastTransaction = async (req, res) => {
  try {
    const payment = await Payment.findById(req.params.id)
      .populate('memberId', 'name memberId');

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found.' });
    }

    // Find the most recent transaction
    const lastTx = await PaymentTransaction.findOne({ paymentId: payment._id })
      .sort({ createdAt: -1 });

    if (!lastTx) {
      return res.status(404).json({ success: false, message: 'No transactions found to undo.' });
    }

    // Validate: would not make totalPaidPaise negative
    if (payment.totalPaidPaise - lastTx.amountPaise < 0) {
      return res.status(400).json({ success: false, message: 'Cannot undo: would make total paid negative.' });
    }

    const previousValues = {
      totalPaidRupees: payment.totalPaidRupees,
      balanceRupees: payment.balanceRupees,
      status: payment.status
    };

    // Subtract the transaction amount from the total paid
    payment.totalPaidPaise -= lastTx.amountPaise;
    payment.recalculateStatus();
    payment.lastUpdatedBy = req.user._id;
    payment.lastUpdatedByName = req.user.displayName;
    await payment.save();

    // Delete the last transaction
    await PaymentTransaction.findByIdAndDelete(lastTx._id);

    // Log it
    await ActivityLog.create({
      userId: req.user._id,
      username: req.user.username,
      action: 'PAYMENT_RECORDED',
      entityType: 'Payment',
      entityId: payment._id,
      previousValues,
      newValues: {
        member: payment.memberId?.name,
        undoneAmountRupees: lastTx.amountPaise / 100,
        totalPaidRupees: payment.totalPaidRupees,
        status: payment.status,
        note: 'Last transaction undone',
        enteredByName: req.user.displayName
      }
    });

    return res.status(200).json({
      success: true,
      message: `Undid last transaction of ₹${(lastTx.amountPaise / 100).toLocaleString('en-IN')} for ${payment.memberId?.name}.`,
      payment
    });
  } catch (error) {
    console.error('undoLastTransaction error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Server error undoing transaction.' });
  }
};

// @desc    Manually update/override pending amount for a payment record
// @route   PUT /api/payments/:id/manual-pending
// @access  Protected
const updateManualPendingAmount = async (req, res) => {
  try {
    const { id } = req.params;
    const { pendingAmount } = req.body;

    const numPending = parseFloat(pendingAmount);
    if (isNaN(numPending) || numPending < 0) {
      return res.status(400).json({ success: false, message: 'Please enter a valid pending amount (0 or greater).' });
    }

    const payment = await Payment.findById(id).populate('collectionPeriodId memberId');
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found.' });
    }

    const period = payment.collectionPeriodId;
    const chittiMultiplier = payment.memberId?.chittiCount || payment.chittiCount || 1;
    const basePaise = (period ? period.actualAmountPaise : 0) * chittiMultiplier;
    const pendingPaise = Math.round(numPending * 100);

    const oldActual = payment.actualAmountPaise;
    payment.manualPendingPaise = pendingPaise;
    payment.actualAmountPaise = basePaise + pendingPaise;
    payment.recalculateStatus();
    payment.lastUpdatedBy = req.user._id;
    payment.lastUpdatedByName = req.user.displayName || req.user.username;

    await payment.save();

    await ActivityLog.create({
      userId: req.user._id,
      username: req.user.username,
      userDisplayName: req.user.displayName || req.user.name || req.user.username,
      action: 'PAYMENT_PENDING_MANUAL_ADJUST',
      entityType: 'Payment',
      entityId: payment._id,
      previousValues: { actualAmountPaise: oldActual },
      newValues: {
        manualPendingPaise: pendingPaise,
        actualAmountPaise: payment.actualAmountPaise,
        status: payment.status
      }
    });

    return res.status(200).json({
      success: true,
      message: `Pending amount updated to ₹${numPending.toLocaleString('en-IN')}.`,
      payment: {
        ...payment.toObject(),
        manualPendingRupees: numPending,
        actualAmountRupees: payment.actualAmountPaise / 100,
        balanceRupees: Math.max(0, (payment.actualAmountPaise - payment.totalPaidPaise) / 100)
      }
    });
  } catch (error) {
    console.error('updateManualPendingAmount error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Server error updating pending amount.' });
  }
};

// @desc    Update/set the base actual amount and/or bonus for this month's collection (applies to period and updates payments)
// @route   PUT /api/payments/:id/collection-amount
// @access  Protected
const updatePaymentCollectionAmount = async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, bonus, applyToAll } = req.body;

    const payment = await Payment.findById(id).populate('collectionPeriodId memberId');
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found.' });
    }

    const period = payment.collectionPeriodId;
    const dateNum = payment.collectionDate;
    let netAmountRupees = null;

    if (amount !== undefined) {
      const numAmount = parseFloat(amount);
      if (isNaN(numAmount) || numAmount < 0) {
        return res.status(400).json({ success: false, message: 'Please enter a valid amount (0 or greater).' });
      }
      netAmountRupees = numAmount;
    }

    let bonusRupees = undefined;
    if (bonus !== undefined) {
      const numBonus = parseFloat(bonus);
      if (isNaN(numBonus) || numBonus < 0) {
        return res.status(400).json({ success: false, message: 'Please enter a valid bonus (0 or greater).' });
      }
      bonusRupees = numBonus;
    }

    let baseAmountPaise = 0;
    if (period) {
      const existingDateCfg = getDateAmountConfig(period, dateNum);
      const nextBonusPaise = bonusRupees !== undefined ? Math.round(bonusRupees * 100) : existingDateCfg.bonusPaise;
      const nextActualPaise = netAmountRupees !== null ? Math.round(netAmountRupees * 100) : existingDateCfg.actualAmountPaise;
      const nextBasicPaise = netAmountRupees !== null
        ? Math.round((netAmountRupees + (nextBonusPaise / 100)) * 100)
        : existingDateCfg.basicAmountPaise;

      if (!period.dateAmounts) {
        period.dateAmounts = new Map();
      }
      period.dateAmounts.set(String(dateNum), {
        basicAmountPaise: nextBasicPaise,
        bonusPaise: nextBonusPaise,
        actualAmountPaise: nextActualPaise
      });
      period.markModified('dateAmounts');
      await period.save();
      baseAmountPaise = nextActualPaise;
    } else {
      baseAmountPaise = netAmountRupees !== null ? Math.round(netAmountRupees * 100) : 0;
    }

    // If applyToAll is true (default), update all payment records for THIS collectionDate ONLY
    if (applyToAll !== false && period) {
      const allPayments = await Payment.find({ collectionPeriodId: period._id, collectionDate: dateNum }).populate('memberId');
      for (const p of allPayments) {
        const chittiCount = p.memberId?.chittiCount || p.chittiCount || 1;
        const pendingPaise = p.manualPendingPaise !== null && p.manualPendingPaise !== undefined
          ? p.manualPendingPaise
          : 0;
        
        p.actualAmountPaise = (baseAmountPaise * chittiCount) + pendingPaise;
        p.recalculateStatus();
        p.lastUpdatedBy = req.user._id;
        p.lastUpdatedByName = req.user.displayName || req.user.username;
        await p.save();
      }
    } else {
      const chittiCount = payment.memberId?.chittiCount || payment.chittiCount || 1;
      const pendingPaise = payment.manualPendingPaise || 0;
      payment.actualAmountPaise = (baseAmountPaise * chittiCount) + pendingPaise;
      payment.recalculateStatus();
      payment.lastUpdatedBy = req.user._id;
      payment.lastUpdatedByName = req.user.displayName || req.user.username;
      await payment.save();
    }

    const updatedPayment = await Payment.findById(id).populate('collectionPeriodId memberId');

    await ActivityLog.create({
      userId: req.user._id,
      username: req.user.username,
      userDisplayName: req.user.displayName || req.user.name || req.user.username,
      action: 'PAYMENT_AMOUNT_ADJUST',
      entityType: 'Payment',
      entityId: payment._id,
      previousValues: { actualAmountPaise: payment.actualAmountPaise },
      newValues: {
        actualAmountPaise: updatedPayment.actualAmountPaise,
        status: updatedPayment.status,
        monthlyBaseRupees: baseAmountPaise / 100,
        bonusRupees: period ? period.bonusPaise / 100 : 0
      }
    });

    const displayAmount = (baseAmountPaise / 100).toLocaleString('en-IN');
    const bonusMsg = bonusRupees !== undefined ? ` (Bonus: ₹${bonusRupees.toLocaleString('en-IN')})` : '';

    return res.status(200).json({
      success: true,
      message: `Month collection amount set to ₹${displayAmount}${bonusMsg}${applyToAll !== false ? ' for all members' : ''}.`,
      payment: updatedPayment
    });
  } catch (error) {
    console.error('updatePaymentCollectionAmount error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Server error setting collection amount.' });
  }
};

// @desc    Get all pending members across all collection dates for a given month & year
// @route   GET /api/payments/pending/all
// @access  Protected
const getAllPendingMembers = async (req, res) => {
  try {
    const { month, year } = req.query;
    const now = new Date();
    const monthNum = parseInt(month, 10) || now.getMonth() + 1;
    const yearNum = parseInt(year, 10) || now.getFullYear();

    const period = await CollectionPeriod.findOne({ month: monthNum, year: yearNum });
    if (!period) {
      return res.status(200).json({
        success: true,
        month: monthNum,
        year: yearNum,
        totalPendingRupees: 0,
        count: 0,
        pendingMembers: []
      });
    }

    const payments = await Payment.find({
      collectionPeriodId: period._id,
      status: { $ne: 'PAID' }
    })
      .populate('memberId', 'name phoneNumber memberId assignedDates isActive isStarred starCount chittiCount')
      .lean();

    const pendingMembers = [];
    let totalPendingPaise = 0;

    for (const p of payments) {
      if (!p.memberId || !p.memberId.isActive) continue;
      const balancePaise = Math.max(0, (p.actualAmountPaise || 0) - (p.totalPaidPaise || 0));
      if (balancePaise <= 0) continue;

      totalPendingPaise += balancePaise;
      pendingMembers.push({
        _id: p._id,
        memberId: p.memberId,
        collectionDate: p.collectionDate,
        actualAmountRupees: (p.actualAmountPaise || 0) / 100,
        totalPaidRupees: (p.totalPaidPaise || 0) / 100,
        balanceRupees: balancePaise / 100,
        status: p.status,
        chittiCount: p.memberId.chittiCount || p.chittiCount || 1
      });
    }

    pendingMembers.sort((a, b) => {
      if (a.collectionDate !== b.collectionDate) return a.collectionDate - b.collectionDate;
      return (a.memberId?.memberId || '').localeCompare(b.memberId?.memberId || '', undefined, { numeric: true });
    });

    return res.status(200).json({
      success: true,
      month: monthNum,
      year: yearNum,
      totalPendingRupees: totalPendingPaise / 100,
      count: pendingMembers.length,
      pendingMembers
    });
  } catch (error) {
    console.error('getAllPendingMembers error:', error);
    return res.status(500).json({ success: false, message: 'Server error retrieving pending members.' });
  }
};

module.exports = {
  getCollectionPayments,
  addPaymentTransaction,
  getPaymentDetails,
  getDashboardSummary,
  getMemberStatement,
  undoLastTransaction,
  updateManualPendingAmount,
  updatePaymentCollectionAmount,
  getAllPendingMembers
};
