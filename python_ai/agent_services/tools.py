from langchain_core.tools import tool
from bson import ObjectId
from agent_services.db_client import get_redis, db


def create_scoped_tools(event_id: str):
    """Build per-request LangGraph tools strictly bound to an authorized ObjectId(event_id)."""
    e_id = ObjectId(event_id)
    event_id_str = str(e_id)

    @tool
    def get_event_overview() -> str:
        """Return total registered teams, capacity, confirmed count, and fee for the current event."""
        event = db.events.find_one({"_id": e_id})
        if not event:
            return "Event not found."

        total_teams = db.teams.count_documents({"eventId": e_id})
        confirmed_teams = db.teams.count_documents({"eventId": e_id, "registrationStatus": "confirmed"})
        checked_in = db.teams.count_documents({"eventId": e_id, "checkedIn": True})

        return (
            f"Event: {event.get('title', 'N/A')}\n"
            f"Capacity: {event.get('maxParticipants', 'Unlimited')}\n"
            f"Total Registered: {total_teams}\n"
            f"Confirmed Teams: {confirmed_teams}\n"
            f"Checked-in at Gate: {checked_in}\n"
            f"Fee: Rs. {event.get('registrationFee', 0)}"
        )

    @tool
    def get_gate_attendance(department: str = "") -> str:
        """Returns live check-in attendance and lists absent teams with leader phone numbers for the current event."""
        query = {"eventId": e_id, "registrationStatus": "confirmed", "checkedIn": False}
        absent_teams = list(db.teams.find(query).limit(10))

        if not absent_teams:
            return "All confirmed teams have checked in at the gate!"

        lines = [f"Absent Teams ({len(absent_teams)} shown):"]
        for t in absent_teams:
            leader_id = t.get("leaderId")
            leader = db.users.find_one({"_id": leader_id}) if leader_id else {}
            lines.append(
                f"- {t.get('teamName')} (Leader: {leader.get('name', leader.get('firstname', 'N/A'))}, "
                f"Phone: {leader.get('phonenumber', 'N/A')})"
            )

        return "\n".join(lines)

    @tool
    def get_meal_stats(slot_id: str) -> str:
        """Queries Redis to get live counts of claimed meal plates for a slot (e.g. lunch, breakfast)."""
        r = get_redis()
        if not r:
            return "Redis is not connected."
        redis_key = f"event:{event_id_str}:meal:{slot_id}:claimed"
        try:
            count = r.scard(redis_key)
            return f"Meal Slot '{slot_id}': {count} participants have collected their food plate so far."
        except Exception as e:
            return f"Could not retrieve meal stats: {e}"

    @tool
    def verify_upi_payment(utr_number: str) -> str:
        """Checks if a 12-digit UPI UTR number is registered for the current event."""
        team = db.teams.find_one({"eventId": e_id, "transactionId": utr_number.strip()})
        if not team:
            return f"UTR {utr_number} is NOT found in registrations."

        return (
            f"UTR {utr_number} belongs to Team '{team.get('teamName')}'.\n"
            f"Payment Status: {team.get('paymentStatus')}\n"
            f"Registration Status: {team.get('registrationStatus')}"
        )

    @tool
    def get_budget_status() -> str:
        """Returns allocated fest budget vs total spent, and category breakdown for the current event."""
        event = db.events.find_one({"_id": e_id})
        if not event or "budget" not in event:
            return "No budget details recorded for this event."

        b = event.get("budget", {})
        cats = b.get("categories", [])
        cat_summary = [
            f"- {c.get('name')}: Rs. {c.get('spentAmount', 0)} / {c.get('allocatedAmount', 0)}"
            for c in cats
        ]
        return (
            f"Total Allocated: Rs. {b.get('totalAllocated', 0)}\n"
            f"Total Spent: Rs. {b.get('totalSpent', 0)}\n"
            f"Categories:\n" + "\n".join(cat_summary)
        )

    @tool
    def filter_teams(department: str = "", status: str = "") -> str:
        """Filter teams registered for the current event by department or registration status."""
        q = {"eventId": e_id}
        if status:
            q["registrationStatus"] = status.lower().strip()

        teams = list(db.teams.find(q).limit(20))
        if department:
            dept_upper = department.upper().strip()
            teams = [
                t for t in teams
                if any(dept_upper in (m.get("department") or "").upper() for m in t.get("members", []))
            ]

        if not teams:
            return f"No teams found matching department '{department}' and status '{status}'."

        lines = [f"Found {len(teams)} matching team(s):"]
        for t in teams:
            members_count = len(t.get("members", []))
            lines.append(
                f"- Team '{t.get('teamName')}' | Status: {t.get('registrationStatus')} | "
                f"Members: {members_count} | Gate Checked-in: {t.get('checkedIn', False)}"
            )
        return "\n".join(lines)

    @tool
    def get_pending_payments() -> str:
        """Lists all teams with unverified or pending manual payments requiring UTR check for the current event."""
        q = {
            "eventId": e_id,
            "$or": [
                {"registrationStatus": "submitted"},
                {"paymentStatus": "pending"},
                {"paymentMode": "manual", "registrationStatus": {"$ne": "confirmed"}}
            ]
        }
        pending = list(db.teams.find(q).limit(15))
        if not pending:
            return "All manual payments have been verified! No pending transactions."

        lines = [f"Pending Payment Verifications ({len(pending)}):"]
        for t in pending:
            utr = t.get("transactionId") or "None"
            lines.append(
                f"- {t.get('teamName')} (UTR: {utr}) | Mode: {t.get('paymentMode')} | Submitted: {t.get('createdAt')}"
            )
        return "\n".join(lines)

    @tool
    def search_team_or_member(query: str) -> str:
        """Search for a team by team name, member name, or college USN within the current event."""
        s = query.lower().strip()
        teams = list(db.teams.find({"eventId": e_id}).limit(100))
        matched = []
        for t in teams:
            if s in (t.get("teamName") or "").lower() or s in (t.get("transactionId") or "").lower():
                matched.append(t)
                continue
            for m in t.get("members", []):
                if (
                    s in (m.get("name") or "").lower()
                    or s in (m.get("collegeId") or "").lower()
                    or s in (m.get("email") or "").lower()
                ):
                    matched.append(t)
                    break

        if not matched:
            return f"No teams or participants matching '{query}' found."

        lines = [f"Search matches for '{query}':"]
        for t in matched[:10]:
            lines.append(
                f"- Team: {t.get('teamName')} | Status: {t.get('registrationStatus')} | UTR: {t.get('transactionId', 'N/A')}"
            )
        return "\n".join(lines)

    return [
        get_event_overview,
        get_gate_attendance,
        verify_upi_payment,
        get_budget_status,
        get_meal_stats,
        filter_teams,
        get_pending_payments,
        search_team_or_member,
    ]
