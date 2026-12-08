export const HISTOGRAM_BUCKETS = [
    { key: "le_10", upper: 10 },
    { key: "le_25", upper: 25 },
    { key: "le_50", upper: 50 },
    { key: "le_100", upper: 100 },
    { key: "le_250", upper: 250 },
    { key: "le_500", upper: 500 },
    { key: "le_1000", upper: 1000 },
    { key: "le_2500", upper: 2500 },
    { key: "le_5000", upper: 5000 },
    { key: "le_inf", upper: 10000 }
]

export const createEmptyBuckets = () => ({
    le_10: 0,
    le_25: 0,
    le_50: 0,
    le_100: 0,
    le_250: 0,
    le_500: 0,
    le_1000: 0,
    le_2500: 0,
    le_5000: 0,
    le_inf: 0
})

export const mergeBuckets = (target, incoming) => {
    if (!incoming) return target
    for (const { key } of HISTOGRAM_BUCKETS) {
        target[key] = (target[key] || 0) + (Number(incoming[key]) || 0)
    }
    return target
}

export const estimatePercentileFromBuckets = (buckets, quantile) => {
    const total = HISTOGRAM_BUCKETS.reduce((sum, b) => sum + (Number(buckets?.[b.key]) || 0), 0)
    if (total === 0) return 0

    const rank = total * quantile
    let cumulative = 0
    let prevUpper = 0

    for (const { key, upper } of HISTOGRAM_BUCKETS) {
        const count = Number(buckets?.[key]) || 0
        if (cumulative + count >= rank && count > 0) {
            const fraction = (rank - cumulative) / count
            return Number((prevUpper + fraction * (upper - prevUpper)).toFixed(2))
        }
        cumulative += count
        prevUpper = upper
    }

    return HISTOGRAM_BUCKETS[HISTOGRAM_BUCKETS.length - 1].upper
}

export const computePercentiles = (buckets) => ({
    p50: estimatePercentileFromBuckets(buckets, 0.5),
    p95: estimatePercentileFromBuckets(buckets, 0.95),
    p99: estimatePercentileFromBuckets(buckets, 0.99),
    approximate: true
})

export default {
    HISTOGRAM_BUCKETS,
    createEmptyBuckets,
    mergeBuckets,
    estimatePercentileFromBuckets,
    computePercentiles
}
