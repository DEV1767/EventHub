const formatTargetLabel = (target) => {
    if (!target) return "target"
    if (typeof target === "string") return target
    const type = target.type || "record"
    const id = target.id || target.requestId || target.filterHash || ""
    return id ? `${type} (${id})` : type
}

export const ACTIONS = Object.freeze({
    // OTP Required (dangerous / destructive / financial / bulk)
    "user.delete": {
        key: "user.delete",
        requiresOtp: true,
        describe: (target) => `Soft-delete ${formatTargetLabel(target)}`
    },
    "user.purge": {
        key: "user.purge",
        requiresOtp: true,
        describe: (target) => `Permanently purge ${formatTargetLabel(target)}`
    },
    "user.role.change": {
        key: "user.role.change",
        requiresOtp: true,
        describe: (target) => `Change role for ${formatTargetLabel(target)}`
    },
    "event.delete": {
        key: "event.delete",
        requiresOtp: true,
        describe: (target) => `Soft-delete ${formatTargetLabel(target)}`
    },
    "event.purge": {
        key: "event.purge",
        requiresOtp: true,
        describe: (target) => `Permanently purge ${formatTargetLabel(target)}`
    },
    "registration.delete": {
        key: "registration.delete",
        requiresOtp: true,
        describe: (target) => `Soft-delete ${formatTargetLabel(target)}`
    },
    "registration.purge": {
        key: "registration.purge",
        requiresOtp: true,
        describe: (target) => `Permanently purge ${formatTargetLabel(target)}`
    },
    "expense.delete": {
        key: "expense.delete",
        requiresOtp: true,
        describe: (target) => `Soft-delete ${formatTargetLabel(target)}`
    },
    "expense.purge": {
        key: "expense.purge",
        requiresOtp: true,
        describe: (target) => `Permanently purge ${formatTargetLabel(target)}`
    },
    "financial.override": {
        key: "financial.override",
        requiresOtp: true,
        describe: (target) => `Override financial state on ${formatTargetLabel(target)}`
    },
    "bulk.*": {
        key: "bulk.*",
        requiresOtp: true,
        describe: (target) => `Execute bulk action on ${formatTargetLabel(target)}`
    },
    "logs.deleteByFilter": {
        key: "logs.deleteByFilter",
        requiresOtp: true,
        describe: (target) => `Delete request logs matching filter (${target?.filterHash || target?.id || "filtered"})`
    },
    "logs.clearAll": {
        key: "logs.clearAll",
        requiresOtp: true,
        describe: (target) => `Clear all request logs (${target?.includePinned ? "including pinned" : "excluding pinned"})`
    },
    "logs.purgeDb": {
        key: "logs.purgeDb",
        requiresOtp: true,
        describe: (target) => `Purge logs database (${formatTargetLabel(target)})`
    },
    "user.subscription": {
        key: "user.subscription",
        requiresOtp: true,
        describe: (target) => `Update subscription for ${formatTargetLabel(target)}`
    },
    "user.wallet": {
        key: "user.wallet",
        requiresOtp: true,
        describe: (target) => `Adjust wallet balance for ${formatTargetLabel(target)}`
    },
    "event.subscription": {
        key: "event.subscription",
        requiresOtp: true,
        describe: (target) => `Update subscription for ${formatTargetLabel(target)}`
    },
    "ops.billing.update": {
        key: "ops.billing.update",
        requiresOtp: true,
        describe: (target) => `Update platform billing config (${formatTargetLabel(target)})`
    },
    "selftest.dangerous": {
        key: "selftest.dangerous",
        requiresOtp: true,
        describe: (target) => `Run Phase 2 step-up self-test on ${formatTargetLabel(target)}`
    },

    // No OTP Required (reads & operational actions)
    "admin.read": {
        key: "admin.read",
        requiresOtp: false,
        describe: (target) => `Read ${formatTargetLabel(target)}`
    },
    "user.suspend": {
        key: "user.suspend",
        requiresOtp: true,
        describe: (target) => `Suspend ${formatTargetLabel(target)}`
    },
    "user.restrict": {
        key: "user.restrict",
        requiresOtp: true,
        describe: (target) => `Restrict ${formatTargetLabel(target)}`
    },
    "user.unsuspend": {
        key: "user.unsuspend",
        requiresOtp: true,
        describe: (target) => `Unsuspend ${formatTargetLabel(target)}`
    },
    "user.forceLogout": {
        key: "user.forceLogout",
        requiresOtp: true,
        describe: (target) => `Force logout ${formatTargetLabel(target)}`
    },
    "ip.unblock": {
        key: "ip.unblock",
        requiresOtp: false,
        describe: (target) => `Unblock IP ${formatTargetLabel(target)}`
    },
    "log.deleteOne": {
        key: "log.deleteOne",
        requiresOtp: true,
        describe: (target) => `Delete single request log ${formatTargetLabel(target)}`
    },
    "log.pin": {
        key: "log.pin",
        requiresOtp: false,
        describe: (target) => `Pin request log ${formatTargetLabel(target)}`
    },
    "log.unpin": {
        key: "log.unpin",
        requiresOtp: false,
        describe: (target) => `Unpin request log ${formatTargetLabel(target)}`
    },
    "errorGroup.resolve": {
        key: "errorGroup.resolve",
        requiresOtp: false,
        describe: (target) => `Resolve error group ${formatTargetLabel(target)}`
    },
    "errorGroup.unresolve": {
        key: "errorGroup.unresolve",
        requiresOtp: false,
        describe: (target) => `Reopen error group ${formatTargetLabel(target)}`
    },
    "email.resend": {
        key: "email.resend",
        requiresOtp: false,
        describe: (target) => `Resend notification email for ${formatTargetLabel(target)}`
    },
    "switch.toggle": {
        key: "switch.toggle",
        requiresOtp: true,
        describe: (target) => `Toggle system switch ${formatTargetLabel(target)}`
    },
    "record.update": {
        key: "record.update",
        requiresOtp: false,
        describe: (target) => `Update ${formatTargetLabel(target)}`
    },
    "record.restore": {
        key: "record.restore",
        requiresOtp: true,
        describe: (target) => `Restore soft-deleted ${formatTargetLabel(target)}`
    },
    "event.recount": {
        key: "event.recount",
        requiresOtp: false,
        describe: (target) => `Recount registrations for ${formatTargetLabel(target)}`
    },
    "event.recalculateBudget": {
        key: "event.recalculateBudget",
        requiresOtp: false,
        describe: (target) => `Recalculate budget for ${formatTargetLabel(target)}`
    },
    "registration.confirmStuck": {
        key: "registration.confirmStuck",
        requiresOtp: true,
        describe: (target) => `Confirm stuck registration ${formatTargetLabel(target)}`
    },
    "whitelist.add": {
        key: "whitelist.add",
        requiresOtp: false,
        describe: (target) => `Add ${formatTargetLabel(target)} to whitelist`
    },
    "whitelist.remove": {
        key: "whitelist.remove",
        requiresOtp: false,
        describe: (target) => `Remove ${formatTargetLabel(target)} from whitelist`
    },
    "ip.ban": {
        key: "ip.ban",
        requiresOtp: false,
        describe: (target) => `Ban IP ${formatTargetLabel(target)}`
    },
    "rateLimit.update": {
        key: "rateLimit.update",
        requiresOtp: false,
        describe: (target) => `Update rate limit config ${formatTargetLabel(target)}`
    },
    "review.resolve": {
        key: "review.resolve",
        requiresOtp: false,
        describe: (target) => `Resolve auto-flagged review for ${formatTargetLabel(target)}`
    },
    "alerts.update": {
        key: "alerts.update",
        requiresOtp: false,
        describe: (target) => `Update alert thresholds ${formatTargetLabel(target)}`
    }
})

export const getActionDefinition = (actionKey) => {
    if (!actionKey || typeof actionKey !== "string") return null
    const trimmed = actionKey.trim()
    if (Object.prototype.hasOwnProperty.call(ACTIONS, trimmed)) {
        return ACTIONS[trimmed]
    }
    if (trimmed.startsWith("bulk.") && trimmed.length > 5) {
        return {
            key: trimmed,
            requiresOtp: true,
            describe: (target) => `Execute bulk action (${trimmed}) on ${formatTargetLabel(target)}`
        }
    }
    return null
}

export const describeAction = (actionKey, target) => {
    const def = getActionDefinition(actionKey)
    if (!def) return null
    return def.describe(target)
}

export default {
    ACTIONS,
    getActionDefinition,
    describeAction
}
