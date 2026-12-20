import re
from typing import Any
from bson import ObjectId
from langchain_core.tools import tool
from agent_services.db_client import get_redis, db

MAX_ROWS = 15
_PRIVILEGED_ROLES = {"organiser", "faculty", "admin"}


def _is_privileged(user_role: str) -> bool:
    return (user_role or "").strip().lower() in _PRIVILEGED_ROLES


def _safe_regex(value: str) -> dict[str, Any]:
    return {"$regex": re.escape((value or "").strip()), "$options": "i"}


def _safe_error(label: str) -> str:
    return f"Unable to retrieve {label} right now due to a database error. Please try again."


def _restrict_msg(label: str) -> str:
    return f"Access restricted: Only the event organiser or admin can view {label}."


def create_scoped_tools(event_id: str, user_role: str = "coordinator", user_id: str = ""):
    """Build strictly read-only LangGraph tools scoped to ObjectId(event_id) and caller role."""
    e_id = ObjectId(event_id)
    event_id_str = str(e_id)
    privileged = _is_privileged(user_role)
    caller_oid = ObjectId(user_id) if (user_id and ObjectId.is_valid(user_id)) else None
    not_deleted = {"isDeleted": {"$ne": True}}

    @tool
    def get_event_overview() -> str:
        """Return capacity, registered/confirmed/pending/rejected/checked-in/locked team counts, fee, and deadline for the current event."""
        try:
            event = db.events.find_one(
                {"_id": e_id, **not_deleted},
                {
                    "title": 1,
                    "maxParticipants": 1,
                    "registrationFee": 1,
                    "registrationEndDate": 1,
                    "startDate": 1,
                    "venue": 1,
                    "participationType": 1,
                    "status": 1,
                },
            )
            if not event:
                return "Event not found or has been deleted."

            base = {"eventId": e_id, **not_deleted}
            total = db.teams.count_documents(base)
            confirmed = db.teams.count_documents({**base, "registrationStatus": "confirmed"})
            pending = db.teams.count_documents(
                {**base, "$or": [{"registrationStatus": "submitted"}, {"paymentStatus": "pending"}]}
            )
            rejected = db.teams.count_documents({**base, "registrationStatus": "rejected"})
            checked_in = db.teams.count_documents({**base, "checkedIn": True})
            locked = db.teams.count_documents({**base, "detailsUnlocked": False})

            lines = [
                f"Event: {event.get('title', 'N/A')} ({event.get('status', 'N/A')})",
                f"Venue: {event.get('venue', 'N/A')} | Type: {event.get('participationType', 'N/A')}",
                f"Fee: Rs. {event.get('registrationFee', 0)} | Capacity: {event.get('maxParticipants', 'Unlimited')}",
                f"Total Teams: {total} | Confirmed: {confirmed} | Pending: {pending} | Rejected: {rejected}",
                f"Checked-in at Gate: {checked_in} | Locked Quota Teams: {locked}",
            ]
            if event.get("registrationEndDate"):
                lines.append(f"Registration Deadline: {event['registrationEndDate']}")
            return "\n".join(lines)
        except Exception:
            return _safe_error("event overview")

    @tool
    def get_gate_attendance(department: str = "") -> str:
        """Return live gate check-in counts and list absent confirmed teams (optional department filter)."""
        try:
            base = {"eventId": e_id, "registrationStatus": "confirmed", **not_deleted}
            dept_clean = (department or "").strip()
            if dept_clean:
                base["members"] = {"$elemMatch": {"department": _safe_regex(dept_clean)}}

            present_count = db.teams.count_documents({**base, "checkedIn": True})
            absent_filter = {**base, "checkedIn": {"$ne": True}}
            absent_total = db.teams.count_documents(absent_filter)
            absent_teams = list(
                db.teams.find(
                    absent_filter,
                    {"teamName": 1, "registrationNumber": 1, "leaderId": 1},
                ).limit(MAX_ROWS)
            )

            header = (
                f"Gate Attendance"
                + (f" (Dept: {dept_clean.upper()})" if dept_clean else "")
                + f": Checked-in={present_count}, Absent={absent_total}"
            )
            if not absent_teams:
                return header + "\nAll matching confirmed teams have checked in."

            leader_ids = [t["leaderId"] for t in absent_teams if t.get("leaderId")]
            leaders = {
                str(u["_id"]): u
                for u in db.users.find(
                    {"_id": {"$in": leader_ids}},
                    {"name": 1, "phonenumber": 1},
                )
            } if leader_ids else {}

            lines = [header, f"Absent Teams ({len(absent_teams)} of {absent_total} shown):"]
            for t in absent_teams:
                ld = leaders.get(str(t.get("leaderId")), {})
                lines.append(
                    f"- {t.get('teamName', 'N/A')} ({t.get('registrationNumber', 'N/A')}) "
                    f"| Leader: {ld.get('name', 'N/A')} | Phone: {ld.get('phonenumber', 'N/A')}"
                )
            return "\n".join(lines)
        except Exception:
            return _safe_error("gate attendance")

    @tool
    def get_meal_stats(slot_name_or_id: str = "") -> str:
        """Return meal plates claimed per slot (checks Redis cache and falls back to MongoDB mealClaims)."""
        try:
            event = db.events.find_one({"_id": e_id, **not_deleted}, {"foodSlots": 1, "isMealDistributionEnabled": 1})
            if not event:
                return "Event not found."
            slots = event.get("foodSlots") or []
            if not slots:
                return "No meal slots are configured for this event."

            target = (slot_name_or_id or "").strip().lower()
            matched_slots = (
                [
                    s for s in slots
                    if target in str(s.get("_id") or s.get("slotId") or "").lower()
                    or target in str(s.get("name") or s.get("label") or "").lower()
                ]
                if target
                else slots
            )
            if not matched_slots:
                avail = ", ".join(str(s.get("name") or s.get("label") or s.get("_id")) for s in slots)
                return f"No meal slot matching '{slot_name_or_id}'. Available slots: {avail}."

            r = get_redis()
            lines = [f"Meal Distribution (Enabled: {bool(event.get('isMealDistributionEnabled', True))}):"]
            for s in matched_slots[:MAX_ROWS]:
                s_id = str(s.get("slotId") or s.get("_id") or "")
                s_name = str(s.get("name") or s.get("label") or s_id)
                count = None
                source = "MongoDB"
                if r and s_id:
                    try:
                        val = r.scard(f"event:{event_id_str}:meal:{s_id}:claimed")
                        if val and int(val) > 0:
                            count = int(val)
                            source = "Redis"
                    except Exception:
                        count = None
                if count is None:
                    agg = list(
                        db.teams.aggregate([
                            {"$match": {"eventId": e_id, **not_deleted, "mealClaims": {"$exists": True, "$ne": []}}},
                            {"$unwind": "$mealClaims"},
                            {"$match": {"$or": [
                                {"mealClaims.slotId": s_id},
                                {"mealClaims.slotName": _safe_regex(s_name)},
                            ]}},
                            {"$count": "total"},
                        ])
                    )
                    count = int(agg[0]["total"]) if agg else 0
                lines.append(f"- {s_name}: {count} plate(s) claimed ({source})")
            return "\n".join(lines)
        except Exception:
            return _safe_error("meal stats")

    @tool
    def verify_upi_payment(utr_number: str) -> str:
        """Check whether a 12-digit UPI UTR exists in either initial transactionId or finalPayment.transactionId for the current event."""
        try:
            clean = (utr_number or "").strip()
            if not clean:
                return "Please provide a valid UTR number to check."
            team = db.teams.find_one(
                {
                    "eventId": e_id,
                    **not_deleted,
                    "$or": [
                        {"transactionId": clean},
                        {"finalPayment.transactionId": clean},
                    ],
                },
                {
                    "teamName": 1,
                    "registrationNumber": 1,
                    "paymentMethod": 1,
                    "paymentStatus": 1,
                    "registrationStatus": 1,
                    "amountPaid": 1,
                    "transactionId": 1,
                    "finalPayment.transactionId": 1,
                    "finalPayment.status": 1,
                    "finalPayment.amount": 1,
                },
            )
            if not team:
                return f"UTR '{clean}' was NOT found in any active registration for this event."

            stage = "Final Round Fee" if (team.get("finalPayment") or {}).get("transactionId") == clean else "Initial Registration Fee"
            return (
                f"UTR {clean} FOUND ({stage}):\n"
                f"- Team: {team.get('teamName', 'N/A')} ({team.get('registrationNumber', 'N/A')})\n"
                f"- Payment Method: {team.get('paymentMethod', 'N/A')} | Status: {team.get('paymentStatus', 'N/A')}\n"
                f"- Amount Paid: Rs. {team.get('amountPaid', 0)} | Registration: {team.get('registrationStatus', 'N/A')}"
            )
        except Exception:
            return _safe_error("UPI payment record")

    @tool
    def get_budget_status() -> str:
        """Return allocated event budget vs spent, expense claim summary counts, and category breakdown (organiser/admin only)."""
        if not privileged:
            return _restrict_msg("full event budget totals")
        try:
            event = db.events.find_one({"_id": e_id, **not_deleted}, {"title": 1, "budget": 1})
            if not event:
                return "Event not found."

            b = event.get("budget") or {}
            cats = b.get("categories") or []
            claims = list(
                db.expenses.find(
                    {"eventId": e_id, **not_deleted},
                    {"approvalStatus": 1, "paymentStatus": 1, "requestedAmount": 1, "approvedAmount": 1},
                )
            )
            pending_cnt = sum(1 for c in claims if c.get("approvalStatus") == "pending")
            approved_cnt = sum(1 for c in claims if c.get("approvalStatus") == "approved")
            rejected_cnt = sum(1 for c in claims if c.get("approvalStatus") == "rejected")
            paid_cnt = sum(1 for c in claims if c.get("paymentStatus") == "paid")
            pending_amt = sum(float(c.get("requestedAmount") or 0) for c in claims if c.get("approvalStatus") == "pending")
            approved_amt = sum(
                float(c.get("approvedAmount") or c.get("requestedAmount") or 0)
                for c in claims
                if c.get("approvalStatus") == "approved" or c.get("paymentStatus") == "paid"
            )
            allocated = float(b.get("totalAllocated") or 0)
            spent = float(b.get("totalSpent") or 0)
            lines = [
                f"Budget for {event.get('title', 'N/A')}:",
                f"- Total Allocated: Rs. {allocated:,.2f} | Recorded Spent: Rs. {spent:,.2f}",
                f"- Expense Claims: {len(claims)} (Pending: {pending_cnt}, Approved: {approved_cnt}, Paid: {paid_cnt}, Rejected: {rejected_cnt})",
                f"- Pending Amount: Rs. {pending_amt:,.2f} | Approved/Paid Amount: Rs. {approved_amt:,.2f}",
            ]
            if cats:
                lines.append("Categories:")
                for c in cats[:MAX_ROWS]:
                    lines.append(
                        f"- {c.get('name', 'Other')}: Rs. {c.get('spentAmount', 0)} / {c.get('allocatedAmount', 0)}"
                    )
            return "\n".join(lines)
        except Exception:
            return _safe_error("budget status")

    @tool
    def get_expense_claims(status: str = "") -> str:
        """Return expense claims with status counts, amounts, and Bill Correctness OCR scores. Coordinators only see their own claims."""
        try:
            base: dict[str, Any] = {"eventId": e_id, **not_deleted}
            if not privileged:
                if caller_oid is None:
                    return _restrict_msg("event expense claims")
                base["coordinatorId"] = caller_oid

            all_claims = list(
                db.expenses.find(
                    base,
                    {
                        "title": 1,
                        "category": 1,
                        "requestedAmount": 1,
                        "approvedAmount": 1,
                        "approvalStatus": 1,
                        "paymentStatus": 1,
                        "aiProcessingStatus": 1,
                        "billAnalysis.correctnessScore": 1,
                        "billAnalysis.confidenceLevel": 1,
                        "billAnalysis.duplicateCheck.potentialDuplicate": 1,
                        "createdAt": 1,
                    },
                ).sort("createdAt", -1).limit(50)
            )

            clean_status = (status or "").lower().strip()
            if clean_status in {"pending", "approved", "rejected"}:
                filtered = [c for c in all_claims if c.get("approvalStatus") == clean_status]
            elif clean_status in {"paid", "settled", "reimbursed"}:
                filtered = [c for c in all_claims if c.get("paymentStatus") == "paid"]
            else:
                filtered = all_claims

            pending_cnt = sum(1 for c in all_claims if c.get("approvalStatus") == "pending")
            approved_cnt = sum(1 for c in all_claims if c.get("approvalStatus") == "approved")
            rejected_cnt = sum(1 for c in all_claims if c.get("approvalStatus") == "rejected")
            paid_cnt = sum(1 for c in all_claims if c.get("paymentStatus") == "paid")
            scope_lbl = "All Event" if privileged else "Your Submitted"
            header = (
                f"{scope_lbl} Expense Claims: {len(all_claims)} "
                f"(Pending: {pending_cnt} | Approved: {approved_cnt} | Paid: {paid_cnt} | Rejected: {rejected_cnt})"
            )
            if not filtered:
                return header + (f"\nNo claims found matching status '{status}'." if clean_status else "\nNo expense claims submitted yet.")

            lines = [header, f"Showing {min(len(filtered), MAX_ROWS)} claim(s):"]
            for c in filtered[:MAX_ROWS]:
                amt = c.get("approvedAmount") or c.get("requestedAmount") or 0
                ba = c.get("billAnalysis") or {}
                score = ba.get("correctnessScore")
                score_txt = (
                    f"{score}% ({ba.get('confidenceLevel', 'SCORED')})"
                    if score is not None
                    else f"OCR {c.get('aiProcessingStatus', 'pending')}"
                )
                dup_flag = " [POSSIBLE DUPLICATE]" if (ba.get("duplicateCheck") or {}).get("potentialDuplicate") else ""
                lines.append(
                    f"- {c.get('title', 'Untitled')} | {c.get('category', 'Other')} | "
                    f"Rs. {amt} | {c.get('approvalStatus', 'pending')} ({c.get('paymentStatus', 'not_paid')}) | "
                    f"Bill Score: {score_txt}{dup_flag}"
                )
            return "\n".join(lines)
        except Exception:
            return _safe_error("expense claims")

    @tool
    def get_flagged_expenses() -> str:
        """List expense claims flagged by Bill Correctness OCR (score < 70%, math/GSTIN fail, amount mismatch, or duplicate bill). Organiser/admin only."""
        if not privileged:
            return _restrict_msg("flagged expense audits")
        try:
            flagged = list(
                db.expenses.find(
                    {
                        "eventId": e_id,
                        **not_deleted,
                        "$or": [
                            {"billAnalysis.correctnessScore": {"$lt": 70}},
                            {"billAnalysis.duplicateCheck.potentialDuplicate": True},
                            {"billAnalysis.amountCheck.matches": False},
                            {"billAnalysis.checks.status": "FAIL"},
                        ],
                    },
                    {
                        "title": 1,
                        "requestedAmount": 1,
                        "approvalStatus": 1,
                        "billAnalysis.correctnessScore": 1,
                        "billAnalysis.confidenceLevel": 1,
                        "billAnalysis.summary": 1,
                        "billAnalysis.duplicateCheck": 1,
                        "billAnalysis.amountCheck": 1,
                    },
                ).limit(MAX_ROWS)
            )
            if not flagged:
                return "No expense claims are currently flagged by Bill Correctness OCR."

            lines = [f"Flagged Expense Claims ({len(flagged)} shown):"]
            for c in flagged:
                ba = c.get("billAnalysis") or {}
                flags = []
                if ba.get("correctnessScore") is not None and ba["correctnessScore"] < 70:
                    flags.append(f"score {ba['correctnessScore']}% ({ba.get('confidenceLevel', 'LOW')})")
                if (ba.get("duplicateCheck") or {}).get("potentialDuplicate"):
                    flags.append(f"duplicate {ba['duplicateCheck'].get('matchPercentage', 0)}%")
                ac = ba.get("amountCheck") or {}
                if ac.get("matches") is False:
                    flags.append(f"claimed Rs. {ac.get('requestedAmount')} vs bill Rs. {ac.get('extractedAmount')}")
                lines.append(
                    f"- {c.get('title', 'Untitled')} (Rs. {c.get('requestedAmount', 0)}, {c.get('approvalStatus', 'pending')}): "
                    + ("; ".join(flags) if flags else (ba.get("summary") or "Check failed"))
                )
            return "\n".join(lines)
        except Exception:
            return _safe_error("flagged expenses")

    @tool
    def filter_teams(department: str = "", status: str = "") -> str:
        """Filter registered teams by department and/or registrationStatus (confirmed, submitted, pending, rejected) directly in MongoDB."""
        try:
            q: dict[str, Any] = {"eventId": e_id, **not_deleted}
            status_clean = (status or "").lower().strip()
            if status_clean:
                q["registrationStatus"] = status_clean
            dept_clean = (department or "").strip()
            if dept_clean:
                q["members"] = {"$elemMatch": {"department": _safe_regex(dept_clean)}}

            total_match = db.teams.count_documents(q)
            teams = list(
                db.teams.find(
                    q,
                    {
                        "teamName": 1,
                        "registrationNumber": 1,
                        "registrationStatus": 1,
                        "paymentStatus": 1,
                        "members": 1,
                        "checkedIn": 1,
                    },
                ).limit(MAX_ROWS)
            )
            if total_match == 0:
                return f"No active teams found matching department='{dept_clean or 'any'}' and status='{status_clean or 'any'}'."

            lines = [f"Found {total_match} matching team(s) ({len(teams)} shown):"]
            for t in teams:
                lines.append(
                    f"- {t.get('teamName', 'N/A')} ({t.get('registrationNumber', 'N/A')}) | "
                    f"Status: {t.get('registrationStatus', 'N/A')} | Pay: {t.get('paymentStatus', 'N/A')} | "
                    f"Members: {len(t.get('members') or [])} | Checked-in: {bool(t.get('checkedIn'))}"
                )
            return "\n".join(lines)
        except Exception:
            return _safe_error("filtered teams")

    @tool
    def get_pending_payments() -> str:
        """List teams with pending initial manual UPI payments OR pending two-stage final fee verification."""
        try:
            q = {
                "eventId": e_id,
                **not_deleted,
                "$or": [
                    {"registrationStatus": "submitted"},
                    {"paymentStatus": "pending"},
                    {"paymentMethod": "manual_upi", "paymentStatus": {"$ne": "verified"}, "registrationStatus": {"$ne": "rejected"}},
                    {"finalPayment.status": "pending"},
                ],
            }
            total = db.teams.count_documents(q)
            pending = list(
                db.teams.find(
                    q,
                    {
                        "teamName": 1,
                        "registrationNumber": 1,
                        "paymentMethod": 1,
                        "paymentStatus": 1,
                        "transactionId": 1,
                        "amountPaid": 1,
                        "finalPayment.status": 1,
                        "finalPayment.transactionId": 1,
                    },
                ).limit(MAX_ROWS)
            )
            if total == 0:
                return "No pending payment verifications found for this event."

            lines = [f"Pending Payment Verifications: {total} ({len(pending)} shown):"]
            for t in pending:
                utr = t.get("transactionId") or (t.get("finalPayment") or {}).get("transactionId") or "None"
                fp = (t.get("finalPayment") or {}).get("status")
                stage = " (Final Fee Pending)" if fp == "pending" else ""
                lines.append(
                    f"- {t.get('teamName', 'N/A')} ({t.get('registrationNumber', 'N/A')}) | "
                    f"Method: {t.get('paymentMethod', 'N/A')} | UTR: {utr}{stage}"
                )
            return "\n".join(lines)
        except Exception:
            return _safe_error("pending payments")

    @tool
    def search_team_or_member(query: str) -> str:
        """Search teams directly in MongoDB by team name, registration number, UTR, member name, college ID/USN, email, or phone."""
        try:
            clean = (query or "").strip()
            if len(clean) < 2:
                return "Please provide at least 2 characters to search."
            rx = _safe_regex(clean)
            q = {
                "eventId": e_id,
                **not_deleted,
                "$or": [
                    {"teamName": rx},
                    {"registrationNumber": rx},
                    {"transactionId": rx},
                    {"finalPayment.transactionId": rx},
                    {"members.name": rx},
                    {"members.collegeId": rx},
                    {"members.email": rx},
                    {"members.phonenumber": rx},
                ],
            }
            total = db.teams.count_documents(q)
            matched = list(
                db.teams.find(
                    q,
                    {
                        "teamName": 1,
                        "registrationNumber": 1,
                        "registrationStatus": 1,
                        "paymentStatus": 1,
                        "transactionId": 1,
                    },
                ).limit(MAX_ROWS)
            )
            if total == 0:
                return f"No teams or participants matching '{clean}' found."

            lines = [f"Search matches for '{clean}' ({len(matched)} of {total} shown):"]
            for t in matched:
                lines.append(
                    f"- {t.get('teamName', 'N/A')} ({t.get('registrationNumber', 'N/A')}) | "
                    f"Status: {t.get('registrationStatus', 'N/A')} | Pay: {t.get('paymentStatus', 'N/A')} | "
                    f"UTR: {t.get('transactionId') or 'N/A'}"
                )
            return "\n".join(lines)
        except Exception:
            return _safe_error("team search")

    @tool
    def get_team_details(query: str) -> str:
        """Get full details for a single team (never exposes bank account numbers)."""
        try:
            clean = (query or "").strip()
            if len(clean) < 2:
                return "Please provide a team name, registration number, or UTR."
            rx = _safe_regex(clean)
            t = db.teams.find_one(
                {
                    "eventId": e_id,
                    **not_deleted,
                    "$or": [
                        {"teamName": rx},
                        {"registrationNumber": rx},
                        {"transactionId": rx},
                        {"finalPayment.transactionId": rx},
                    ],
                },
                {
                    "teamName": 1,
                    "registrationNumber": 1,
                    "registrationStatus": 1,
                    "paymentMethod": 1,
                    "paymentStatus": 1,
                    "amountPaid": 1,
                    "transactionId": 1,
                    "submissionStatus": 1,
                    "finalPayment.status": 1,
                    "finalPayment.amount": 1,
                    "checkedIn": 1,
                    "mealClaims": 1,
                    "members": 1,
                    "detailsUnlocked": 1,
                },
            )
            if not t:
                return f"No team found matching '{clean}'."

            members = t.get("members") or []
            member_lines = [
                f"  - {m.get('name', 'N/A')} ({m.get('department', 'N/A')}, ID: {m.get('collegeId', 'N/A')})"
                for m in members[:10]
            ]
            fp = t.get("finalPayment") or {}
            lines = [
                f"Team: {t.get('teamName', 'N/A')} ({t.get('registrationNumber', 'N/A')})",
                f"Status: {t.get('registrationStatus', 'N/A')} | Checked-in: {bool(t.get('checkedIn'))} | Unlocked: {t.get('detailsUnlocked', True)}",
                f"Payment: {t.get('paymentMethod', 'N/A')} / {t.get('paymentStatus', 'N/A')} | Paid: Rs. {t.get('amountPaid', 0)} | UTR: {t.get('transactionId') or 'N/A'}",
                f"PPT Status: {t.get('submissionStatus', 'not_required')} | Final Fee: {fp.get('status', 'N/A')}",
                f"Meals Claimed: {len(t.get('mealClaims') or [])}",
                f"Members ({len(members)}):",
                *member_lines,
            ]
            return "\n".join(lines)
        except Exception:
            return _safe_error("team details")

    @tool
    def get_revenue_summary() -> str:
        """Return total collected revenue by method (Razorpay vs Manual UPI vs Final PPT fee), pending revenue, and locked teams (organiser/admin only)."""
        if not privileged:
            return _restrict_msg("revenue summary")
        try:
            teams = list(
                db.teams.find(
                    {"eventId": e_id, **not_deleted},
                    {
                        "paymentMethod": 1,
                        "paymentStatus": 1,
                        "registrationStatus": 1,
                        "amountPaid": 1,
                        "detailsUnlocked": 1,
                        "finalPayment.status": 1,
                        "finalPayment.amount": 1,
                    },
                )
            )
            rzp = upi = final_fee = pending_amt = 0.0
            free_cnt = paid_cnt = locked_cnt = 0
            for t in teams:
                if t.get("detailsUnlocked") is False:
                    locked_cnt += 1
                amt = float(t.get("amountPaid") or 0)
                if amt == 0 and t.get("paymentMethod") == "free":
                    free_cnt += 1
                elif t.get("paymentStatus") in {"verified", "paid", "completed"} or t.get("registrationStatus") == "confirmed":
                    paid_cnt += 1
                    if t.get("paymentMethod") == "razorpay":
                        rzp += amt
                    else:
                        upi += amt
                elif t.get("paymentStatus") == "pending" or t.get("registrationStatus") == "submitted":
                    pending_amt += amt

                fp = t.get("finalPayment") or {}
                if fp.get("status") in {"verified", "paid", "completed"}:
                    final_fee += float(fp.get("amount") or 0)
                elif fp.get("status") == "pending":
                    pending_amt += float(fp.get("amount") or 0)

            total_collected = rzp + upi + final_fee
            return (
                f"Revenue Summary ({len(teams)} total team(s)):\n"
                f"- Total Collected: Rs. {total_collected:,.2f}\n"
                f"  - Razorpay: Rs. {rzp:,.2f}\n"
                f"  - Manual UPI: Rs. {upi:,.2f}\n"
                f"  - Final Round / PPT Fees: Rs. {final_fee:,.2f}\n"
                f"- Pending Verification Revenue: Rs. {pending_amt:,.2f}\n"
                f"- Free Teams: {free_cnt} | Paid Confirmed Teams: {paid_cnt} | Locked Quota Teams: {locked_cnt}"
            )
        except Exception:
            return _safe_error("revenue summary")

    @tool
    def get_department_breakdown() -> str:
        """Return team and check-in counts grouped by department and college type."""
        try:
            agg = list(
                db.teams.aggregate([
                    {"$match": {"eventId": e_id, **not_deleted}},
                    {"$unwind": {"path": "$members", "preserveNullAndEmptyArrays": False}},
                    {"$group": {
                        "_id": {"$toUpper": {"$ifNull": ["$members.department", "UNKNOWN"]}},
                        "participants": {"$sum": 1},
                        "checkedInTeams": {"$addToSet": {"$cond": [{"$eq": ["$checkedIn", True]}, "$_id", None]}},
                        "teams": {"$addToSet": "$_id"},
                    }},
                    {"$sort": {"participants": -1}},
                    {"$limit": MAX_ROWS},
                ])
            )
            if not agg:
                return "No participant department data found yet for this event."

            lines = ["Department Breakdown:"]
            for row in agg:
                dept = row["_id"] or "UNKNOWN"
                t_cnt = len(row.get("teams") or [])
                ci_cnt = len([x for x in (row.get("checkedInTeams") or []) if x is not None])
                lines.append(
                    f"- {dept}: {row.get('participants', 0)} participant(s) across {t_cnt} team(s) (Checked-in teams: {ci_cnt})"
                )
            return "\n".join(lines)
        except Exception:
            return _safe_error("department breakdown")

    @tool
    def get_ppt_submissions(status: str = "") -> str:
        """Return counts and list of two-stage PPT submissions (pending/shortlisted/rejected)."""
        try:
            base = {"eventId": e_id, **not_deleted}
            all_docs = list(
                db.teams.find(
                    {**base, "submissionStatus": {"$exists": True, "$ne": "not_required"}},
                    {"teamName": 1, "registrationNumber": 1, "submissionStatus": 1, "finalPayment.status": 1},
                ).limit(100)
            )
            if not all_docs:
                return "No PPT submissions found for this event."

            counts: dict[str, int] = {}
            for d in all_docs:
                st = str(d.get("submissionStatus") or "pending").lower()
                counts[st] = counts.get(st, 0) + 1

            clean_status = (status or "").lower().strip()
            filtered = [d for d in all_docs if str(d.get("submissionStatus") or "").lower() == clean_status] if clean_status else all_docs
            summary = " | ".join(f"{k.title()}: {v}" for k, v in sorted(counts.items()))
            lines = [f"PPT Submissions ({len(all_docs)} total — {summary}):"]
            for d in filtered[:MAX_ROWS]:
                fp = (d.get("finalPayment") or {}).get("status", "N/A")
                lines.append(
                    f"- {d.get('teamName', 'N/A')} ({d.get('registrationNumber', 'N/A')}) | "
                    f"PPT: {d.get('submissionStatus', 'N/A')} | Final Fee: {fp}"
                )
            return "\n".join(lines)
        except Exception:
            return _safe_error("PPT submissions")

    @tool
    def get_coordinators_and_mentors() -> str:
        """List appointed event coordinators (no secrets/codes) and assigned mentors."""
        try:
            coords = list(
                db.coordinators.find(
                    {"eventId": e_id, **not_deleted},
                    {"userId": 1, "roleTrack": 1, "invitationStatus": 1, "canReviewSubmissions": 1},
                ).limit(MAX_ROWS)
            )
            event = db.events.find_one({"_id": e_id, **not_deleted}, {"mentors": 1}) or {}
            mentors = event.get("mentors") or []

            user_ids = [c["userId"] for c in coords if c.get("userId")]
            users = {
                str(u["_id"]): u
                for u in db.users.find({"_id": {"$in": user_ids}}, {"name": 1, "department": 1})
            } if user_ids else {}

            lines = [f"Coordinators ({len(coords)}):"]
            if not coords:
                lines.append("- None appointed yet.")
            for c in coords:
                u = users.get(str(c.get("userId")), {})
                ppt_flag = " | PPT Reviewer" if c.get("canReviewSubmissions") else ""
                lines.append(
                    f"- {u.get('name', 'N/A')} ({u.get('department', 'N/A')}) | "
                    f"Status: {c.get('invitationStatus', 'N/A')} | Track: {c.get('roleTrack', 'General')}{ppt_flag}"
                )

            lines.append(f"\nMentors ({len(mentors)}):")
            if not mentors:
                lines.append("- None assigned yet.")
            for m in mentors[:MAX_ROWS]:
                if isinstance(m, dict):
                    lines.append(f"- {m.get('name', 'N/A')} ({m.get('department', m.get('role', 'Mentor'))})")
                else:
                    lines.append(f"- {m}")
            return "\n".join(lines)
        except Exception:
            return _safe_error("coordinators and mentors")

    return [
        get_event_overview,
        get_gate_attendance,
        get_meal_stats,
        verify_upi_payment,
        get_budget_status,
        get_expense_claims,
        get_flagged_expenses,
        filter_teams,
        get_pending_payments,
        search_team_or_member,
        get_team_details,
        get_revenue_summary,
        get_department_breakdown,
        get_ppt_submissions,
        get_coordinators_and_mentors,
    ]
