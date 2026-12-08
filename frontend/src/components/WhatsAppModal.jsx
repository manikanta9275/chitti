import React, { useState, useEffect } from 'react';
import axios from 'axios';

const MONTH_NAMES_EN = [
  '', 'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const MONTH_NAMES_TE = [
  '', 'జనవరి', 'ఫిబ్రవరి', 'మార్చి', 'ఏప్రిల్', 'మే', 'జూన్',
  'జూలై', 'ఆగస్టు', 'సెప్టెంబర్', 'అక్టోబర్', 'నవంబర్', 'డిసెంబర్'
];

function WhatsAppModal({
  payment,
  baseMonthAmount = 0,
  basicAmount = 5000,
  bonus = 0,
  month,
  year,
  date,
  onClose
}) {
  const [phoneNumber, setPhoneNumber] = useState('');
  const [language, setLanguage] = useState('en'); // 'en' | 'te'
  const [messagePattern, setMessagePattern] = useState('summary'); // 'summary' | 'detailed'
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const apiBaseUrl = import.meta.env.VITE_API_URL || 'http://localhost:5000/api';

  const memberName = payment.memberId?.name || 'Member';
  const initialPhone = payment.memberId?.phoneNumber || '';

  // Calculations
  const basicAmt = basicAmount || 0;
  const bonusAmt = bonus || 0;
  const netMonthAmount = baseMonthAmount || Math.max(0, basicAmt - bonusAmt);
  const paymentActualAmt = payment.actualAmountRupees || (payment.actualAmountPaise ? payment.actualAmountPaise / 100 : 0);
  const pendingAmount = Math.max(0, paymentActualAmt - netMonthAmount);
  const totalAmount = netMonthAmount + pendingAmount;
  const paidAmount = payment.totalPaidRupees || (payment.totalPaidPaise ? payment.totalPaidPaise / 100 : 0);
  const balanceAmount = payment.balanceRupees !== undefined ? payment.balanceRupees : Math.max(0, totalAmount - paidAmount);

  // Clean and format phone number with country code 91 for India if 10 digits
  const getFormattedPhone = (raw) => {
    if (!raw) return '';
    let digits = raw.replace(/\D/g, '');
    if (digits.length === 10) {
      digits = '91' + digits;
    }
    return digits;
  };

  const generateTemplate = (lang, pattern) => {
    const curPattern = pattern || messagePattern;
    const curLang = lang || language;

    if (curPattern === 'reminder') {
      if (curLang === 'te') {
        const monthTe = MONTH_NAMES_TE[month] || '';
        return `నమస్కారం,

చిట్టీ చెల్లింపు రిమైండర్:
• చిట్టీ తేదీ (Date): ${date} ${monthTe} ${year}
• చెల్లించవలసిన బకాయి (Due Amount): ₹${balanceAmount.toLocaleString('en-IN')}

దయచేసి త్వరగా చెల్లించగలరు.

- K.V.V. Satyanarayana Chitti Funds Collections`;
      }

      const monthEn = MONTH_NAMES_EN[month] || '';
      return `Hello,

Gentle Reminder for your Chitti payment:
• Date of Chitti: ${date} ${monthEn} ${year}
• Due Amount: ₹${balanceAmount.toLocaleString('en-IN')}

Please pay at your earliest convenience.

- K.V.V. Satyanarayana Chitti Funds Collections`;
    }

    if (curPattern === 'summary') {
      if (curLang === 'te') {
        const monthTe = MONTH_NAMES_TE[month] || '';
        return `Hi
తేదీ: ${date} ${monthTe} ${year}
చిట్టీ చెల్లింపు వివరాలు:

• మొత్తం (Total Amount): ₹${totalAmount.toLocaleString('en-IN')}
• చెల్లించినది (Paid Amount): ₹${paidAmount.toLocaleString('en-IN')}
• బకాయి (Pending Amount): ₹${balanceAmount.toLocaleString('en-IN')}

- K.V.V. Satyanarayana Chitti Funds Collections`;
      }

      const monthEn = MONTH_NAMES_EN[month] || '';
      return `Hi
Date: ${date} ${monthEn} ${year}
Chitti Payment Details:

• Total Amount: ₹${totalAmount.toLocaleString('en-IN')}
• Paid Amount: ₹${paidAmount.toLocaleString('en-IN')}
• Pending Amount: ₹${balanceAmount.toLocaleString('en-IN')}

- K.V.V. Satyanarayana Chitti Funds Collections`;
    }

    // Detailed pattern (previous pattern)
    if (curLang === 'te') {
      const monthTe = MONTH_NAMES_TE[month] || '';
      return `నమస్కారం,

${date} ${monthTe} ${year} చిట్టీ కలెక్షన్ చెల్లింపు వివరాలు:

• సాధారణ మొత్తం (Amount): ₹${basicAmt.toLocaleString('en-IN')}
• బోనస్ (Bonus): ₹${bonusAmt.toLocaleString('en-IN')}
• ప్రస్తుత నెల మొత్తం (This Month): ₹${netMonthAmount.toLocaleString('en-IN')}
• పాత బకాయి (Pending Amount): ₹${pendingAmount.toLocaleString('en-IN')}
• మొత్తం చెల్లించవలసినది (Total Amount): ₹${totalAmount.toLocaleString('en-IN')}
• చెల్లించినది (Paid Amount): ₹${paidAmount.toLocaleString('en-IN')}
• మిగిలిన బకాయి (Remaining Balance): ₹${balanceAmount.toLocaleString('en-IN')}


దయచేసి మిగిలిన బకాయి మొత్తాన్ని త్వరగా చెల్లించగలరు.

- K.V.V. Satyanarayana Chitti Funds Collections`;
    }

    const monthEn = MONTH_NAMES_EN[month] || '';
    return `Hello,

Your payment details for ${date} ${monthEn} ${year}:

• Amount: ₹${basicAmt.toLocaleString('en-IN')}
• Bonus: ₹${bonusAmt.toLocaleString('en-IN')}
• This Month Amount: ₹${netMonthAmount.toLocaleString('en-IN')}
• Pending Amount: ₹${pendingAmount.toLocaleString('en-IN')}
• Total Amount Due: ₹${totalAmount.toLocaleString('en-IN')}
• Paid Amount: ₹${paidAmount.toLocaleString('en-IN')}
• Remaining Balance: ₹${balanceAmount.toLocaleString('en-IN')}


Please clear the remaining balance at your earliest convenience.

- K.V.V. Satyanarayana Chitti Funds Collections`;
  };

  // Generate initial default message
  useEffect(() => {
    setPhoneNumber(initialPhone);
    setMessage(generateTemplate(language, messagePattern));
  }, [payment, baseMonthAmount, basicAmount, bonus, month, year, date]);

  // When language switches, re-generate message
  const handleLanguageChange = (lang) => {
    setLanguage(lang);
    setMessage(generateTemplate(lang, messagePattern));
  };

  // When pattern switches, re-generate message
  const handlePatternChange = (pat) => {
    setMessagePattern(pat);
    setMessage(generateTemplate(language, pat));
  };

  const formattedPhone = getFormattedPhone(phoneNumber);
  const encodedText = encodeURIComponent(message);

  const isMobile = typeof navigator !== 'undefined' && /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);

  // Dedicated direct URLs:
  // On laptops, web.whatsapp.com opens WhatsApp Web directly with chat loaded!
  // On phones, api.whatsapp.com triggers the native WhatsApp app.
  const webWhatsAppUrl = formattedPhone
    ? `https://web.whatsapp.com/send?phone=${formattedPhone}&text=${encodedText}`
    : `https://web.whatsapp.com/send?text=${encodedText}`;

  const appWhatsAppUrl = formattedPhone
    ? `https://api.whatsapp.com/send?phone=${formattedPhone}&text=${encodedText}`
    : `https://api.whatsapp.com/send?text=${encodedText}`;

  const primaryWhatsAppUrl = isMobile ? appWhatsAppUrl : webWhatsAppUrl;

  const handleLinkClick = () => {
    // Asynchronously record reminder log in the background
    axios.post(`${apiBaseUrl}/reminders/generate`, {
      paymentId: payment._id,
      customPhoneNumber: phoneNumber
    }).catch((err) => {
      console.warn('Logging reminder on backend skipped:', err);
    });

    setTimeout(() => {
      onClose();
    }, 700);
  };

  const handleCopyMessage = () => {
    navigator.clipboard.writeText(message);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  return (
    <div className="modal show d-block" style={{ backgroundColor: 'rgba(0,0,0,0.6)' }} tabIndex="-1">
      <div className="modal-dialog modal-dialog-centered modal-lg">
        <div className="modal-content border-0 shadow-lg">
          {/* Header */}
          <div className="modal-header bg-success text-white py-3">
            <h5 className="modal-title fw-bold d-flex align-items-center gap-2 mb-0">
              <i className="bi bi-whatsapp fs-4"></i>
              Send WhatsApp Payment Reminder 
            </h5>
            <button type="button" className="btn-close btn-close-white" onClick={onClose}></button>
          </div>

          <div className="modal-body p-4">
            {error && (
              <div className="alert alert-danger py-2 small mb-3">
                <i className="bi bi-exclamation-triangle-fill me-1"></i>
                {error}
              </div>
            )}

            {/* Member & Collection Overview */}
            <div className="p-3 bg-light rounded-3 border mb-3">
              <div className="row g-2 align-items-center">
                <div className="col-12 col-md-6">
                  <strong className="text-dark fs-5">{memberName}</strong>
                  <span className="badge bg-secondary-subtle text-secondary border font-monospace ms-2">
                    {payment.memberId?.memberId}
                  </span>
                </div>
                <div className="col-12 col-md-6 text-md-end">
                  <span className="fw-semibold text-primary">
                    {date} {MONTH_NAMES_EN[month]} {year}
                  </span>
                </div>
              </div>

              <hr className="my-2" />

              <div className="row g-2 text-center pt-1">
                <div className="col-4 col-md-2">
                  <small className="text-muted d-block" style={{ fontSize: '11px' }}>Amount</small>
                  <span className="fw-bold text-secondary">₹{basicAmt.toLocaleString('en-IN')}</span>
                </div>
                <div className="col-4 col-md-2">
                  <small className="text-muted d-block" style={{ fontSize: '11px' }}>Bonus</small>
                  <span className="fw-bold text-warning-emphasis">₹{bonusAmt.toLocaleString('en-IN')}</span>
                </div>
                <div className="col-4 col-md-2">
                  <small className="text-muted d-block" style={{ fontSize: '11px' }}>This Month</small>
                  <span className="fw-bold text-primary">₹{netMonthAmount.toLocaleString('en-IN')}</span>
                </div>
                <div className="col-4 col-md-2">
                  <small className="text-muted d-block" style={{ fontSize: '11px' }}>Pending</small>
                  <span className="fw-bold text-warning-emphasis">₹{pendingAmount.toLocaleString('en-IN')}</span>
                </div>
                <div className="col-4 col-md-2">
                  <small className="text-muted d-block" style={{ fontSize: '11px' }}>Total Paid</small>
                  <span className="fw-bold text-success">₹{paidAmount.toLocaleString('en-IN')}</span>
                </div>
                <div className="col-4 col-md-2">
                  <small className="text-muted d-block" style={{ fontSize: '11px' }}>Remaining</small>
                  <span className="fw-bold text-danger">₹{balanceAmount.toLocaleString('en-IN')}</span>
                </div>
              </div>
            </div>

            {/* Phone Number Input */}
            <div className="mb-3">
              <label className="form-label small fw-semibold text-secondary d-flex justify-content-between mb-1">
                <span>
                  WhatsApp Phone Number <span className="text-danger">*</span>
                </span>
                <span className="text-muted font-monospace small">
                  Formatted: <strong>+{formattedPhone || '—'}</strong>
                </span>
              </label>
              <div className="input-group">
                <span className="input-group-text bg-light text-success fw-bold">
                  <i className="bi bi-telephone-fill me-1"></i>
                </span>
                <input
                  type="text"
                  className="form-control form-control-lg fw-bold font-monospace"
                  placeholder="e.g. 9876543210 or +919876543210"
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                />
              </div>
              {/* <small className="text-muted">
                10-digit Indian mobile numbers will automatically have <code>+91</code> added.
              </small> */}
            </div>

            {/* Message Pattern & Language Selector Controls */}
            <div className="mb-3 p-3 bg-light rounded-3 border">
              <div className="row g-2 align-items-center">
                {/* Pattern / Type Selector */}
                <div className="col-12 col-md-7">
                  <label className="form-label small fw-bold text-dark mb-1 d-block">
                    <i className="bi bi-chat-text text-primary me-1"></i>
                    Message Type / మెసేజ్ రకం:
                  </label>
                  <div className="btn-group btn-group-sm w-100" role="group">
                    <button
                      type="button"
                      className={`btn px-2 fw-semibold ${messagePattern === 'summary' ? 'btn-primary shadow-xs' : 'btn-outline-primary bg-white'}`}
                      onClick={() => handlePatternChange('summary')}
                    >
                      <i className="bi bi-lightning-charge me-1"></i>
                      Quick (Total/Paid/Pending)
                    </button>
                    <button
                      type="button"
                      className={`btn px-2 fw-semibold ${messagePattern === 'detailed' ? 'btn-primary shadow-xs' : 'btn-outline-primary bg-white'}`}
                      onClick={() => handlePatternChange('detailed')}
                    >
                      <i className="bi bi-list-check me-1"></i>
                      Full Breakdown (Previous)
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${messagePattern === 'reminder' ? 'btn-primary fw-semibold' : 'btn-outline-secondary'}`}
                      onClick={() => handlePatternChange('reminder')}
                    >
                      Reminder
                    </button>
                  </div>
                </div>

                {/* Language Selector */}
                <div className="col-12 col-md-5">
                  <label className="form-label small fw-bold text-dark mb-1 d-block">
                    <i className="bi bi-translate text-primary me-1"></i>
                    Language / భాష:
                  </label>
                  <div className="btn-group btn-group-sm w-100" role="group">
                    <button
                      type="button"
                      className={`btn px-3 fw-semibold ${language === 'en' ? 'btn-primary shadow-xs' : 'btn-outline-primary bg-white'}`}
                      onClick={() => handleLanguageChange('en')}
                    >
                      English
                    </button>
                    <button
                      type="button"
                      className={`btn px-3 fw-semibold ${language === 'te' ? 'btn-primary shadow-xs' : 'btn-outline-primary bg-white'}`}
                      onClick={() => handleLanguageChange('te')}
                    >
                      తెలుగు
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${messagePattern === 'reminder' ? 'btn-primary fw-semibold' : 'btn-outline-secondary'}`}
                      onClick={() => handlePatternChange('reminder')}
                    >
                      Reminder
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Editable Message Preview */}
            <div className="mb-3">
              <div className="d-flex justify-content-between align-items-center mb-1">
                <label className="form-label small fw-semibold text-secondary mb-0">
                  Message Preview ({messagePattern === 'summary' ? 'Quick' : 'Full Breakdown'} • {language === 'te' ? 'Telugu' : 'English'} — Editable)
                </label>
                <button
                  type="button"
                  className="btn btn-link btn-sm p-0 text-decoration-none text-muted"
                  onClick={handleCopyMessage}
                >
                  <i className={`bi ${copied ? 'bi-check-all text-success' : 'bi-clipboard'} me-1`}></i>
                  {copied ? 'Copied!' : 'Copy Text'}
                </button>
              </div>
              <textarea
                className="form-control font-monospace text-dark"
                rows="8"
                style={{ fontSize: '13px', lineHeight: '1.5' }}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              ></textarea>
            </div>
          </div>

          {/* Footer */}
          <div className="modal-footer bg-light d-flex justify-content-between align-items-center">
            <button type="button" className="btn btn-outline-secondary" onClick={onClose} disabled={loading}>
              Cancel
            </button>
            <div className="d-flex align-items-center gap-2">
              {phoneNumber && (
                <a
                  href={`tel:${phoneNumber}`}
                  className="btn btn-outline-secondary d-inline-flex align-items-center gap-1 shadow-xs"
                  title={`Direct phone call to ${memberName} (${phoneNumber})`}
                >
                  <i className="bi bi-telephone-fill text-success"></i> Call
                </a>
              )}
              {!isMobile && (
                <a
                  href={appWhatsAppUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`btn btn-outline-success d-inline-flex align-items-center gap-1 ${
                    !formattedPhone || formattedPhone.length < 10 ? 'disabled' : ''
                  }`}
                  onClick={handleLinkClick}
                  title="Open WhatsApp Desktop application"
                >
                  <i className="bi bi-laptop"></i> Desktop App
                </a>
              )}
              <a
                href={primaryWhatsAppUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`btn btn-success fw-bold d-inline-flex align-items-center gap-2 px-4 shadow-sm ${
                  !formattedPhone || formattedPhone.length < 10 ? 'disabled' : ''
                }`}
                onClick={handleLinkClick}
              >
                <i className="bi bi-whatsapp fs-5"></i>
                {isMobile ? 'Open WhatsApp & Send' : 'Open WhatsApp Web & Send'}
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default WhatsAppModal;
