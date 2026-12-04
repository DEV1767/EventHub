import Coordinator from "../models/coordinator.models.js"
import { ApiError } from "./apiHandler.js"

/**
 * Normalizes a college identifier for strict tenant comparisons.
 */
export const normalizeCollege = (value) => String(value || "").trim().toLowerCase()

/**
 * Returns true only when both institution names are non-empty and identical.
 */
export const isSameCollege = (collegeA, collegeB) => {
    const a = normalizeCollege(collegeA)
    const b = normalizeCollege(collegeB)
    return Boolean(a && b && a === b)
}

/**
 * Default-deny event access check supporting creator, accepted coordinator, admin,
 * and optional same-college staff roles.
 */
export const assertEventAccess = async (
    event,
    user,
    { allowCollegeStaff = false, staffRoles = ["faculty", "principal"], errorMessage = "Access denied: Insufficient permissions" } = {}
) => {
    if (!event || !user || !user._id) {
        throw new ApiError(403, errorMessage)
    }

    if (user.role === "admin") {
        return true
    }

    if (event.createdBy && event.createdBy.toString() === user._id.toString()) {
        return true
    }

    if (allowCollegeStaff && staffRoles.includes(user.role) && isSameCollege(event.collegename, user.collegename)) {
        return true
    }

    const isAcceptedCoordinator = await Coordinator.exists({
        eventId: event._id,
        userId: user._id,
        invitationStatus: "accepted"
    })
    if (isAcceptedCoordinator) {
        return true
    }

    throw new ApiError(403, errorMessage)
}
