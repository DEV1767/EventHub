export const ENABLE_TEAM_QUOTA_LOCK = process.env.ENABLE_TEAM_QUOTA_LOCK === "true"
export const DEFAULT_FREE_TEAM_LIMIT = 15
export const DEFAULT_COMMISSION_PERCENT = 5
export const COMMISSION_TIER_THRESHOLD = 1500
export const HIGH_FEE_COMMISSION_PERCENT = 2.5

export function resolveCommissionPercent(registrationFee, billingConfig = null) {
    const fee = Math.max(0, Number(registrationFee) || 0)
    if (fee <= 0) return 0
    const threshold = Number(billingConfig?.commissionThreshold) || COMMISSION_TIER_THRESHOLD
    const highPct =
        billingConfig?.highFeeCommissionPercent !== undefined
            ? Math.max(0, Number(billingConfig.highFeeCommissionPercent))
            : HIGH_FEE_COMMISSION_PERCENT
    const lowPct =
        billingConfig?.lowFeeCommissionPercent !== undefined
            ? Math.max(0, Number(billingConfig.lowFeeCommissionPercent))
            : DEFAULT_COMMISSION_PERCENT
    return fee >= threshold ? highPct : lowPct
}

export function calculateTeamPlatformFee(registrationFee, customPercent = null, billingConfig = null) {
    const fee = Math.max(0, Number(registrationFee) || 0)
    if (fee <= 0) return 0
    const pct =
        customPercent !== null && customPercent !== undefined && Number.isFinite(Number(customPercent))
            ? Math.max(0, Number(customPercent))
            : resolveCommissionPercent(fee, billingConfig)
    const raw = (fee * pct) / 100
    return Math.round(raw * 100) / 100
}

export function isUserSubscriptionActive(user) {
    const sub = user?.subscription
    if (!sub) return false
    if (sub.isFreeOverride === true) return true
    if (sub.plan === "free_forever") return true
    if (["pro_monthly", "campus_annual"].includes(sub.plan)) {
        if (!sub.validUntil) return true
        return new Date(sub.validUntil).getTime() > Date.now()
    }
    return false
}
