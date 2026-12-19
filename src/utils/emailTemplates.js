import { buildQrPassHtmlTable, createQrPassImageUrl } from "./qr.js"

const escapeHtml = (value) =>
    String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")

const formatDetailRows = (rows = []) =>
    rows
        .filter((row) => row && row.value !== undefined && row.value !== null && String(row.value).trim() !== "")
        .map(
            (row, index) => `
            <tr>
                <td valign="top" style="padding: 11px 14px; font-size: 12.5px; font-weight: 600; color: #64748B; white-space: nowrap; ${index > 0 ? "border-top: 1px solid #FFEDD5;" : ""} width: 36%;">
                    ${escapeHtml(row.label)}
                </td>
                <td valign="top" style="padding: 11px 14px; font-size: 13.5px; font-weight: 700; color: #0F172A; text-align: right; word-break: break-word; ${index > 0 ? "border-top: 1px solid #FFEDD5;" : ""}">
                    ${escapeHtml(row.value)}
                </td>
            </tr>`
        )
        .join("")

const getFrontendBaseUrl = () => {
    const raw = (process.env.FRONTEND_URL || process.env.CORS_ORIGIN || "https://eventhub-eight-delta.vercel.app")
        .split(",")[0]
        .trim()
        .replace(/\/$/, "")
    return /^https?:\/\//i.test(raw) ? raw : "https://eventhub-eight-delta.vercel.app"
}

const getBrandLogoUrl = () => {
    if (process.env.EMAIL_LOGO_URL) return process.env.EMAIL_LOGO_URL.trim()
    const base = getFrontendBaseUrl()
    return /^https:\/\//i.test(base)
        ? `${base}/eventhub-logo.png`
        : "https://eventhub-eight-delta.vercel.app/eventhub-logo.png"
}

const renderEmailLayout = ({
    badge,
    heading,
    preheader = "",
    bodyHtml,
    logoUrl = getBrandLogoUrl(),
    portalUrl = getFrontendBaseUrl(),
    footerNote = "This is an automated notification from EventHub. Please do not reply directly to this email."
}) => `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${escapeHtml(heading)}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #FFF7ED; font-family: 'Plus Jakarta Sans', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #0F172A; -webkit-font-smoothing: antialiased;">
    ${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader)}</div>` : ""}
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFF7ED; padding: 24px 10px;">
        <tr>
            <td align="center">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width: 580px; background-color: #FFFFFF; border: 1px solid #FED7AA; border-radius: 18px; overflow: hidden; box-shadow: 0 10px 30px rgba(234, 88, 12, 0.08);">
                    <!-- Brand Header -->
                    <tr>
                        <td style="background-color: #FF6B00; background-image: linear-gradient(135deg, #FF7A1A 0%, #EA580C 100%); padding: 20px 22px;">
                            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                                <tr>
                                    <td valign="middle">
                                        <a href="${escapeHtml(portalUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration: none;">
                                            <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                                                <tr>
                                                    <td valign="middle" align="center" style="background-color: #FFFFFF; width: 38px; height: 38px; border-radius: 10px; padding: 4px;">
                                                        <img src="${escapeHtml(logoUrl)}" alt="EventHub Logo" width="30" height="30" style="display: block; width: 30px; height: 30px; border: 0; object-fit: contain;" />
                                                    </td>
                                                    <td valign="middle" style="padding-left: 10px;">
                                                        <div style="color: #FFFFFF; font-size: 18px; font-weight: 800; letter-spacing: -0.4px; line-height: 1.1;">EventHub</div>
                                                        <div style="color: #FFEDD5; font-size: 10px; font-weight: 600; letter-spacing: 0.4px; margin-top: 2px;">CAMPUS EVENTS &amp; QR PASSES</div>
                                                    </td>
                                                </tr>
                                            </table>
                                        </a>
                                    </td>
                                    <td align="right" valign="middle" style="padding-left: 8px;">
                                        <span style="display: inline-block; white-space: nowrap; background-color: rgba(255, 255, 255, 0.2); border: 1px solid rgba(255, 255, 255, 0.35); color: #FFFFFF; font-size: 10px; font-weight: 700; letter-spacing: 0.5px; padding: 5px 10px; border-radius: 999px; text-transform: uppercase;">
                                            ${escapeHtml(badge)}
                                        </span>
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>

                    <!-- Body Content -->
                    <tr>
                        <td style="padding: 24px 22px 22px 22px;">
                            <h1 style="margin: 0 0 12px 0; font-size: 21px; line-height: 1.3; font-weight: 800; color: #0F172A; letter-spacing: -0.4px;">
                                ${escapeHtml(heading)}
                            </h1>
                            ${bodyHtml}
                        </td>
                    </tr>

                    <!-- Footer -->
                    <tr>
                        <td style="background-color: #FFFBF7; border-top: 1px solid #FFEDD5; padding: 18px 22px; text-align: center;">
                            <p style="margin: 0 0 8px 0; font-size: 13px; font-weight: 600; color: #334155;">
                                Made with <span style="color: #FF6B00; font-size: 15px; line-height: 1;">&#9829;</span> by
                                <a href="https://my-portfoliyo-nine.vercel.app/" target="_blank" rel="noopener noreferrer" style="color: #FF6B00; font-weight: 800; text-decoration: none;">Shivam</a>
                                <span style="color: #64748B;">and</span>
                                <a href="${escapeHtml(portalUrl)}" target="_blank" rel="noopener noreferrer" style="color: #FF6B00; font-weight: 800; text-decoration: none;">Team</a>
                            </p>
                            <p style="margin: 0; font-size: 11px; line-height: 1.5; color: #94A3B8;">
                                ${escapeHtml(footerNote)}
                            </p>
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>`

export const buildOtpEmailHtml = ({ otp, expiryMinutes = 5 }) =>
    renderEmailLayout({
        badge: "Email Verification",
        heading: "Verify Your EventHub Email",
        preheader: `Your EventHub verification code is ${otp}. Valid for ${expiryMinutes} minutes.`,
        bodyHtml: `
            <p style="margin: 0 0 18px 0; font-size: 15px; line-height: 1.65; color: #475569;">
                Use the one-time verification code below to complete your EventHub account registration:
            </p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin: 20px 0;">
                <tr>
                    <td align="center" style="background-color: #FFF7ED; border: 2px dashed #FB923C; border-radius: 14px; padding: 22px 16px;">
                        <div style="font-size: 11px; font-weight: 700; letter-spacing: 1.4px; text-transform: uppercase; color: #EA580C; margin-bottom: 8px;">
                            One-Time Passcode
                        </div>
                        <div style="font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 32px; font-weight: 800; letter-spacing: 7px; color: #EA580C; line-height: 1.1; padding-left: 7px; white-space: nowrap;">
                            ${escapeHtml(otp)}
                        </div>
                    </td>
                </tr>
            </table>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFFBF7; border-left: 4px solid #FF6B00; border-radius: 0 10px 10px 0;">
                <tr>
                    <td style="padding: 12px 16px; font-size: 13.5px; line-height: 1.55; color: #475569;">
                        This code expires in <strong style="color: #0F172A;">${escapeHtml(expiryMinutes)} minutes</strong>. Never share this OTP with anyone. If you didn't request this, you can safely ignore this email.
                    </td>
                </tr>
            </table>
        `
    })

export const buildPasswordResetOtpEmailHtml = ({ otp, expiryMinutes = 10 }) =>
    renderEmailLayout({
        badge: "Password Reset",
        heading: "Reset Your Password",
        preheader: `Your EventHub password reset OTP is ${otp}. Valid for ${expiryMinutes} minutes.`,
        bodyHtml: `
            <p style="margin: 0 0 18px 0; font-size: 15px; line-height: 1.65; color: #475569;">
                Use the 6-digit verification code below to reset your EventHub account password:
            </p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin: 20px 0;">
                <tr>
                    <td align="center" style="background-color: #FFF7ED; border: 2px dashed #FB923C; border-radius: 14px; padding: 22px 16px;">
                        <div style="font-size: 11px; font-weight: 700; letter-spacing: 1.4px; text-transform: uppercase; color: #EA580C; margin-bottom: 8px;">
                            Password Reset OTP
                        </div>
                        <div style="font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 32px; font-weight: 800; letter-spacing: 7px; color: #EA580C; line-height: 1.1; padding-left: 7px; white-space: nowrap;">
                            ${escapeHtml(otp)}
                        </div>
                    </td>
                </tr>
            </table>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFFBF7; border-left: 4px solid #FF6B00; border-radius: 0 10px 10px 0;">
                <tr>
                    <td style="padding: 12px 16px; font-size: 13.5px; line-height: 1.55; color: #475569;">
                        This code expires in <strong style="color: #0F172A;">${escapeHtml(expiryMinutes)} minutes</strong>. If you did not request a password reset, you can safely ignore this email.
                    </td>
                </tr>
            </table>
        `
    })

export const buildPasswordResetEmailHtml = ({ resetUrl, expiryMinutes = 20 }) => {
    const safeUrl = escapeHtml(resetUrl)
    return renderEmailLayout({
        badge: "Security",
        heading: "Reset Your Password",
        preheader: `Reset your EventHub password within ${expiryMinutes} minutes.`,
        bodyHtml: `
            <p style="margin: 0 0 18px 0; font-size: 15px; line-height: 1.65; color: #475569;">
                We received a request to reset the password for your EventHub account. Click the button below to choose a new password:
            </p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin: 24px 0;">
                <tr>
                    <td align="center">
                        <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #FF6B00; background-image: linear-gradient(135deg, #FF7A1A 0%, #EA580C 100%); padding: 14px 28px; font-size: 15px; font-weight: 700; color: #FFFFFF; text-decoration: none; border-radius: 12px; white-space: nowrap;">
                            Reset Password &rarr;
                        </a>
                    </td>
                </tr>
            </table>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFFBF7; border: 1px solid #FFEDD5; border-radius: 12px; margin-bottom: 16px;">
                <tr>
                    <td style="padding: 13px 16px; font-size: 13.5px; line-height: 1.55; color: #475569;">
                        This secure link expires in <strong style="color: #0F172A;">${escapeHtml(expiryMinutes)} minutes</strong>. If you did not request a password reset, you can safely ignore this email.
                    </td>
                </tr>
            </table>
            <p style="margin: 0; font-size: 12px; line-height: 1.55; color: #64748B; word-break: break-all;">
                Trouble clicking the button? Copy this link into your browser:<br />
                <a href="${safeUrl}" style="color: #EA580C; text-decoration: underline;">${safeUrl}</a>
            </p>
        `
    })
}

const formatIstDateTime = (value) => {
    if (!value) return ""
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return ""
    return `${date.toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        weekday: "short",
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true
    })} IST`
}

const formatTeamRosterRows = (members = []) =>
    members
        .filter((m) => m && (m.name || m.email))
        .map((member, index) => {
            const roleLabel = index === 0 ? "Team Leader" : `Member ${index + 1}`
            const badgeStyle =
                index === 0
                    ? "background-color: #FF6B00; color: #FFFFFF;"
                    : "background-color: #FFEDD5; color: #C2410C;"
            return `
            <tr>
                <td valign="middle" style="padding: 11px 14px; ${index > 0 ? "border-top: 1px solid #FFEDD5;" : ""}">
                    <div style="font-size: 13.5px; font-weight: 700; color: #0F172A;">
                        ${escapeHtml(member.name || member.email)}
                    </div>
                    ${member.email ? `<div style="font-size: 12px; color: #64748B; margin-top: 2px; word-break: break-all;">${escapeHtml(member.email)}</div>` : ""}
                    ${member.department ? `<div style="font-size: 11px; font-weight: 600; color: #EA580C; margin-top: 2px; letter-spacing: 0.3px;">${escapeHtml(member.department)}</div>` : ""}
                </td>
                <td align="right" valign="middle" style="padding: 11px 14px; white-space: nowrap; ${index > 0 ? "border-top: 1px solid #FFEDD5;" : ""}">
                    <span style="display: inline-block; white-space: nowrap; ${badgeStyle} font-size: 10.5px; font-weight: 700; padding: 4px 10px; border-radius: 999px; letter-spacing: 0.3px;">
                        ${escapeHtml(roleLabel)}
                    </span>
                </td>
            </tr>`
        })
        .join("")

const renderHallPassBoxHtml = ({
    isConfirmed,
    registrationNumber,
    teamId = "",
    eventId = "",
    qrPassUrl = "",
    pendingSubtitle = "Pending verification — your QR Hall Pass will be emailed automatically once approved."
}) => {
    const resolvedQrUrl =
        qrPassUrl ||
        (isConfirmed && teamId && eventId && registrationNumber
            ? createQrPassImageUrl({ teamId, registrationNumber, eventId })
            : "")
    const inlineQrHtml =
        isConfirmed && !resolvedQrUrl && teamId && eventId && registrationNumber
            ? buildQrPassHtmlTable(teamId, registrationNumber, eventId, 5)
            : ""

    return `
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin: 18px 0;">
            <tr>
                <td align="center" style="background-color: #FFF7ED; border: 2px dashed #FB923C; border-radius: 14px; padding: 18px 14px;">
                    <div style="font-size: 11px; font-weight: 700; letter-spacing: 1.2px; text-transform: uppercase; color: #EA580C; margin-bottom: 6px;">
                        ${isConfirmed ? "Official Gate &amp; Meal Hall Pass" : "Registration ID"}
                    </div>
                    <div style="font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 19px; font-weight: 800; letter-spacing: 1px; color: #0F172A; line-height: 1.25; white-space: nowrap;">
                        ${escapeHtml(registrationNumber)}
                    </div>
                    ${isConfirmed && resolvedQrUrl ? `
                    <div style="margin: 14px auto 10px auto; display: inline-block; background-color: #FFFFFF; padding: 10px; border-radius: 12px; border: 1px solid #FED7AA;">
                        <img src="${escapeHtml(resolvedQrUrl)}" alt="QR Hall Pass ${escapeHtml(registrationNumber)}" width="190" height="190" style="display: block; width: 190px; height: 190px; border: 0;" />
                    </div>` : isConfirmed && inlineQrHtml ? `
                    <div style="margin: 14px auto 10px auto; display: inline-block; background-color: #FFFFFF; padding: 8px; border-radius: 12px; border: 1px solid #FED7AA;">
                        ${inlineQrHtml}
                    </div>` : ""}
                    <div style="font-size: 12px; font-weight: 600; color: #C2410C; margin-top: 6px; line-height: 1.5;">
                        ${isConfirmed
                            ? "Your Hall Pass QR PNG is also attached to this email. Save it on your phone and show it at the venue gate &amp; meal counter (no login required!)."
                            : escapeHtml(pendingSubtitle)}
                    </div>
                </td>
            </tr>
        </table>
    `
}

export const buildTeamRegistrationSuccessEmailHtml = ({
    userName,
    eventTitle,
    registrationNumber,
    teamName,
    paymentStatus,
    registrationStatus = "confirmed",
    venue = "",
    startDate = "",
    members = [],
    teamId = "",
    eventId = "",
    qrPassUrl = "",
    passEnabled = true,
    isPptRequired = false
}) => {
    const isConfirmed = registrationStatus === "confirmed"
    const portalUrl = getFrontendBaseUrl()
    const formattedStart = formatIstDateTime(startDate)
    const rosterHtml = formatTeamRosterRows(members)

    return renderEmailLayout({
        badge: isConfirmed ? (passEnabled ? "Hall Pass Confirmed" : "Registration Confirmed") : "Registration Received",
        heading: isConfirmed ? (passEnabled ? "Registration Confirmed — Your Hall Pass" : "Registration Confirmed!") : "Registration Submitted!",
        preheader: `${teamName} (${registrationNumber}) registered for ${eventTitle}.`,
        portalUrl,
        bodyHtml: `
            <p style="margin: 0 0 18px 0; font-size: 15px; line-height: 1.65; color: #475569;">
                Hello <strong style="color: #0F172A;">${escapeHtml(userName)}</strong>,<br />
                ${isConfirmed
                    ? `Your registration for <strong style="color: #EA580C;">${escapeHtml(teamName)}</strong> in <strong style="color: #0F172A;">${escapeHtml(eventTitle)}</strong> is confirmed!`
                    : `We have received your registration for <strong style="color: #EA580C;">${escapeHtml(teamName)}</strong> in <strong style="color: #0F172A;">${escapeHtml(eventTitle)}</strong>.`}
            </p>

            <!-- Highlighted Registration ID & Optional Official QR Hall Pass -->
            ${passEnabled ? renderHallPassBoxHtml({
                isConfirmed,
                registrationNumber,
                teamId,
                eventId,
                qrPassUrl,
                pendingSubtitle: isPptRequired
                    ? "Pending shortlisting — your QR Hall Pass will be emailed automatically once your team is shortlisted and confirmed."
                    : "Pending verification — your QR Hall Pass will be emailed automatically once approved."
            }) : renderHallPassBoxHtml({
                isConfirmed: false,
                registrationNumber,
                pendingSubtitle: isConfirmed
                    ? "Your registration is confirmed. Keep your Registration ID handy for check-in at the venue."
                    : isPptRequired
                        ? "Pending shortlisting — your Registration ID will be confirmed once your team is shortlisted."
                        : "Pending verification — your Registration ID will be confirmed once approved."
            })}

            <!-- Event & Payment Summary -->
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFFBF7; border: 1px solid #FED7AA; border-radius: 14px; overflow: hidden; margin: 18px 0;">
                ${formatDetailRows([
                    { label: "Event", value: eventTitle },
                    { label: "Registration ID", value: registrationNumber },
                    { label: "Team / Entry", value: teamName },
                    ...(members.length > 0 ? [{ label: "Team Size", value: `${members.length} Member${members.length === 1 ? "" : "s"}` }] : []),
                    ...(venue ? [{ label: "Venue", value: venue }] : []),
                    ...(formattedStart ? [{ label: "Starts", value: formattedStart }] : []),
                    { label: "Payment Status", value: paymentStatus ? String(paymentStatus).replace(/_/g, " ").toUpperCase() : "" }
                ])}
            </table>

            ${rosterHtml ? `
            <!-- Team Roster -->
            <div style="font-size: 12px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.7px; color: #EA580C; margin: 18px 0 8px 0;">
                Registered Roster
            </div>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFFFFF; border: 1px solid #FED7AA; border-radius: 14px; overflow: hidden; margin-bottom: 20px;">
                ${rosterHtml}
            </table>` : ""}

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin: 22px 0 6px 0;">
                <tr>
                    <td align="center">
                        <a href="${escapeHtml(portalUrl)}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background-color: #FF6B00; background-image: linear-gradient(135deg, #FF7A1A 0%, #EA580C 100%); padding: 13px 28px; font-size: 14.5px; font-weight: 700; color: #FFFFFF; text-decoration: none; border-radius: 12px; white-space: nowrap;">
                            Open EventHub Portal &rarr;
                        </a>
                    </td>
                </tr>
            </table>
        `
    })
}

export const buildRegistrationConfirmedEmailHtml = (params) =>
    buildTeamRegistrationSuccessEmailHtml(params)

export const buildSubmissionShortlistedEmailHtml = ({
    userName,
    eventTitle,
    teamName,
    feedback,
    finalFee = 0,
    registrationNumber = "",
    teamId = "",
    eventId = "",
    isConfirmed = false,
    qrPassUrl = "",
    passEnabled = true
}) =>
    renderEmailLayout({
        badge: isConfirmed ? "Shortlisted & Confirmed" : "Shortlisted",
        heading: isConfirmed ? (passEnabled ? "Shortlisted! Here Is Your Hall Pass" : "Shortlisted & Confirmed!") : "Congratulations! You're in the Final Round",
        preheader: `Team ${teamName} has been shortlisted for ${eventTitle}.`,
        bodyHtml: `
            <p style="margin: 0 0 16px 0; font-size: 15px; line-height: 1.65; color: #475569;">
                Dear <strong style="color: #0F172A;">${escapeHtml(userName)}</strong>,<br />
                Great news! Your team <strong style="color: #EA580C;">${escapeHtml(teamName)}</strong> has been selected in the screening round for <strong style="color: #0F172A;">${escapeHtml(eventTitle)}</strong>.
            </p>
            ${isConfirmed && registrationNumber ? renderHallPassBoxHtml({
                isConfirmed: passEnabled,
                registrationNumber,
                teamId,
                eventId,
                qrPassUrl,
                pendingSubtitle: "Your participation is confirmed! Keep your Registration ID handy for venue check-in."
            }) : ""}
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFFBF7; border: 1px solid #FED7AA; border-radius: 14px; overflow: hidden; margin: 18px 0;">
                ${formatDetailRows([
                    { label: "Event", value: eventTitle },
                    ...(registrationNumber ? [{ label: "Registration ID", value: registrationNumber }] : []),
                    { label: "Team Name", value: teamName },
                    { label: "Status", value: isConfirmed ? "SHORTLISTED & CONFIRMED" : "SHORTLISTED" },
                    ...(finalFee > 0 ? [{ label: "Final Participation Fee", value: `₹${finalFee}` }] : [])
                ])}
            </table>
            ${feedback ? `
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFF7ED; border-left: 4px solid #FF6B00; border-radius: 0 10px 10px 0; margin-bottom: 16px;">
                <tr>
                    <td style="padding: 12px 16px; font-size: 13.5px; line-height: 1.55; color: #475569;">
                        <strong style="color: #0F172A;">Reviewer Feedback:</strong> ${escapeHtml(feedback)}
                    </td>
                </tr>
            </table>` : ""}
            <p style="margin: 0; font-size: 14px; line-height: 1.6; color: #475569;">
                ${finalFee > 0
                    ? `<strong>Next Step:</strong> Log in to EventHub and complete the final participation fee of <strong style="color: #EA580C;">₹${escapeHtml(finalFee)}</strong> to unlock your Hall Pass.`
                    : isConfirmed
                        ? `Your final participation spot is confirmed! Save the attached Hall Pass PNG for quick check-in on event day.`
                        : `Your final participation spot is confirmed!`}
            </p>
        `
    })

export const buildExpenseApprovedEmailHtml = ({
    coordinatorName,
    claimTitle,
    approvedAmount
}) =>
    renderEmailLayout({
        badge: "Accounts Desk",
        heading: "Expense Claim Approved",
        preheader: `Your reimbursement claim "${claimTitle}" (₹${approvedAmount}) was approved.`,
        bodyHtml: `
            <p style="margin: 0 0 16px 0; font-size: 15px; line-height: 1.65; color: #475569;">
                Dear <strong style="color: #0F172A;">${escapeHtml(coordinatorName)}</strong>,<br />
                Your reimbursement claim has been reviewed and approved by the EventHub Accounts Desk.
            </p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #FFFBF7; border: 1px solid #FED7AA; border-radius: 14px; overflow: hidden; margin: 18px 0;">
                ${formatDetailRows([
                    { label: "Claim Title", value: claimTitle },
                    { label: "Approved Amount", value: `₹${approvedAmount}` },
                    { label: "Status", value: "APPROVED" }
                ])}
            </table>
            <p style="margin: 0; font-size: 13.5px; line-height: 1.6; color: #64748B;">
                You can track the reimbursement status anytime in your EventHub Coordinator Finance dashboard.
            </p>
        `
    })
