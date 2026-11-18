import os
import sys
from reportlab.lib.pagesizes import letter
from reportlab.lib import colors
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.platypus import (
    SimpleDocTemplate,
    Paragraph,
    Spacer,
    Table,
    TableStyle,
    KeepTogether,
    HRFlowable,
    PageBreak
)
from reportlab.pdfgen import canvas

class NumberedCanvas(canvas.Canvas):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._saved_page_states = []

    def showPage(self):
        self._saved_page_states.append(dict(self.__dict__))
        self._startPage()

    def save(self):
        num_pages = len(self._saved_page_states)
        for state in self._saved_page_states:
            self.__dict__.update(state)
            self.draw_page_decorations(num_pages)
            canvas.Canvas.showPage(self)
        canvas.Canvas.save(self)

    def draw_page_decorations(self, page_count):
        self.saveState()
        self.setFont("Helvetica", 8.5)
        self.setFillColor(colors.HexColor("#718096"))
        page_text = f"Page {self._pageNumber} of {page_count}"
        self.drawRightString(letter[0] - 36, 22, page_text)
        self.drawString(36, 22, "EventHub — Complete API Endpoints & Postman Reference Guide")
        self.setStrokeColor(colors.HexColor("#CBD5E0"))
        self.setLineWidth(0.5)
        self.line(36, 34, letter[0] - 36, 34)
        self.restoreState()


def build_pdf(filename):
    doc = SimpleDocTemplate(
        filename,
        pagesize=letter,
        leftMargin=36,
        rightMargin=36,
        topMargin=36,
        bottomMargin=44
    )

    styles = getSampleStyleSheet()

    title_style = ParagraphStyle(
        'DocTitle',
        fontName='Helvetica-Bold',
        fontSize=20,
        leading=24,
        textColor=colors.HexColor('#1A365D')
    )
    subtitle_style = ParagraphStyle(
        'DocSubtitle',
        fontName='Helvetica',
        fontSize=10,
        leading=14,
        textColor=colors.HexColor('#4A5568')
    )
    h1_style = ParagraphStyle(
        'SectionH1',
        fontName='Helvetica-Bold',
        fontSize=13,
        leading=17,
        textColor=colors.HexColor('#2B6CB0'),
        spaceBefore=10,
        spaceAfter=4
    )
    h2_style = ParagraphStyle(
        'SectionH2',
        fontName='Helvetica-Bold',
        fontSize=10.5,
        leading=14,
        textColor=colors.HexColor('#2D3748'),
        spaceBefore=6,
        spaceAfter=3
    )
    body_style = ParagraphStyle(
        'BodyDark',
        fontName='Helvetica',
        fontSize=8.5,
        leading=11.5,
        textColor=colors.HexColor('#2D3748')
    )
    code_style = ParagraphStyle(
        'CodeSnippet',
        fontName='Courier',
        fontSize=7.5,
        leading=9.5,
        textColor=colors.HexColor('#2C5282'),
        backColor=colors.HexColor('#F7FAFC')
    )

    story = []

    # Title Banner
    story.append(Paragraph("EventHub: Complete API Endpoints & Testing Guide", title_style))
    story.append(Paragraph("Master reference containing every backend route, frontend UI mapping, and role-based Postman test suites.", subtitle_style))
    story.append(Spacer(1, 8))
    story.append(HRFlowable(width="100%", thickness=1.5, color=colors.HexColor('#3182CE'), spaceAfter=10))

    # Architecture Summary
    meta_table = Table([
        [Paragraph("<b>Base URLs</b>", body_style), Paragraph("Express Gateway: <code>http://localhost:8000/api/v1</code> &bull; Python AI Microservice: <code>http://localhost:8001/api</code>", body_style)],
        [Paragraph("<b>Global Auth</b>", body_style), Paragraph("Header: <code>Authorization: Bearer {{token}}</code> (JWT with role claims: student, faculty, coordinator, admin)", body_style)],
        [Paragraph("<b>Core Services</b>", body_style), Paragraph("MongoDB Atlas (Persistence), Upstash Redis (< 3ms Cache/OTP), Qdrant Cloud (Vector RAG), Groq LLM (gpt-oss-20b)", body_style)]
    ], colWidths=[100, 440])
    meta_table.setStyle(TableStyle([
        ('BACKGROUND', (0,0), (-1,-1), colors.HexColor('#F7FAFC')),
        ('BOX', (0,0), (-1,-1), 1, colors.HexColor('#CBD5E0')),
        ('INNERGRID', (0,0), (-1,-1), 0.5, colors.HexColor('#E2E8F0')),
        ('TOPPADDING', (0,0), (-1,-1), 4),
        ('BOTTOMPADDING', (0,0), (-1,-1), 4),
        ('LEFTPADDING', (0,0), (-1,-1), 6),
        ('RIGHTPADDING', (0,0), (-1,-1), 6),
    ]))
    story.append(meta_table)
    story.append(Spacer(1, 10))

    # =========================================================================
    # PART 1: FRONTEND UI OVERVIEW
    # =========================================================================
    story.append(Paragraph("1. Frontend UI/UX Architecture Overview", h1_style))
    
    ui_overview_data = [
        [Paragraph("<b>Role / Portal</b>", body_style), Paragraph("<b>Key Screens & UI Components</b>", body_style), Paragraph("<b>Associated API Endpoints</b>", body_style)],
        [
            Paragraph("<b>Student Portal</b>", body_style),
            Paragraph("&bull; <b>Event Discovery:</b> Filter chips (Tech, Cultural, Sports), search bar, event grid.<br/>"
                      "&bull; <b>Event Details:</b> Venue, fee card, schedule countdown, rules tab.<br/>"
                      "&bull; <b>Floating RAG Chatbot:</b> Ask questions about rules/eligibility in real-time.<br/>"
                      "&bull; <b>Registration Modal:</b> Team roster entry + UPI QR & UTR submission.<br/>"
                      "&bull; <b>My Passes:</b> Digital ticket card with signed QR pass for gate check-in.", body_style),
            Paragraph("<code>GET /events</code><br/><code>GET /events/:id</code><br/><code>POST /ai/rag/chat</code><br/><code>POST /teams/register</code><br/><code>GET /teams/my-teams</code>", body_style)
        ],
        [
            Paragraph("<b>Coordinator Portal</b>", body_style),
            Paragraph("&bull; <b>Event-Day Operations Console:</b> Live check-in counter cards.<br/>"
                      "&bull; <b>Gate QR Scanner:</b> Camera viewfinder verifying participant entrance QR.<br/>"
                      "&bull; <b>Food Counter Scanner:</b> Slot selector (Lunch/Dinner) + duplicate claim blocker.<br/>"
                      "&bull; <b>Operations Copilot:</b> Side drawer with quick operational queries.", body_style),
            Paragraph("<code>POST /users/onboard-coordinator</code><br/><code>GET /events/:id/event-day-data</code><br/><code>POST /teams/check-in</code><br/><code>POST /teams/scan-food</code><br/><code>POST /ai/agent/query</code>", body_style)
        ],
        [
            Paragraph("<b>Faculty Portal</b>", body_style),
            Paragraph("&bull; <b>Event Studio:</b> Create/Edit event with category, fee, and budget caps.<br/>"
                      "&bull; <b>AI Rulebook Dropzone:</b> Drag-and-drop PDF upload directly to Qdrant.<br/>"
                      "&bull; <b>Redis Pre-warm Button:</b> 'Ready for Event' lock to snapshot attendees in RAM.<br/>"
                      "&bull; <b>Coordinator Management:</b> Invite coordinators by email, track onboarding.<br/>"
                      "&bull; <b>Budget Health Bar:</b> Visual progress bar with 80%/90% threshold alarms.", body_style),
            Paragraph("<code>POST /events</code><br/><code>POST /events/:id/ai-documents</code><br/><code>POST /events/:id/ai-sync</code><br/><code>POST /events/:id/load-event-data</code><br/><code>POST /events/:id/coordinators</code><br/><code>POST /ai/agent/query</code>", body_style)
        ]
    ]
    ui_table = Table(ui_overview_data, colWidths=[110, 260, 170])
    ui_table.setStyle(TableStyle([
        ('BACKGROUND', (0,0), (-1,0), colors.HexColor('#EDF2F7')),
        ('BOX', (0,0), (-1,-1), 1, colors.HexColor('#CBD5E0')),
        ('INNERGRID', (0,0), (-1,-1), 0.5, colors.HexColor('#E2E8F0')),
        ('TOPPADDING', (0,0), (-1,-1), 5),
        ('BOTTOMPADDING', (0,0), (-1,-1), 5),
        ('LEFTPADDING', (0,0), (-1,-1), 6),
        ('RIGHTPADDING', (0,0), (-1,-1), 6),
    ]))
    story.append(ui_table)
    story.append(Spacer(1, 10))

    # =========================================================================
    # PART 2: COMPLETE API ENDPOINTS DIRECTORY
    # =========================================================================
    story.append(Paragraph("2. Complete Backend API Endpoints Directory", h1_style))
    story.append(Paragraph("All endpoints run on Express Gateway (<code>http://localhost:8000/api/v1</code>).", subtitle_style))
    story.append(Spacer(1, 4))

    def make_table(title, rows):
        t_data = [[Paragraph("<b>Method & Route</b>", body_style), Paragraph("<b>Role / Auth</b>", body_style), Paragraph("<b>Payload & Purpose</b>", body_style)]]
        for r in rows:
            m_color = "#3182CE" if r[0] == "POST" else ("#38A169" if r[0] == "GET" else ("#805AD5" if r[0] == "PATCH" else "#D69E2E"))
            t_data.append([
                Paragraph(f"<font color='{m_color}'><b>{r[0]}</b></font><br/><code>{r[1]}</code>", body_style),
                Paragraph(r[2], body_style),
                Paragraph(r[3], body_style)
            ])
        t = Table(t_data, colWidths=[150, 110, 280])
        t.setStyle(TableStyle([
            ('BACKGROUND', (0,0), (-1,0), colors.HexColor('#EDF2F7')),
            ('BOX', (0,0), (-1,-1), 1, colors.HexColor('#CBD5E0')),
            ('INNERGRID', (0,0), (-1,-1), 0.5, colors.HexColor('#E2E8F0')),
            ('TOPPADDING', (0,0), (-1,-1), 4),
            ('BOTTOMPADDING', (0,0), (-1,-1), 4),
            ('LEFTPADDING', (0,0), (-1,-1), 5),
            ('RIGHTPADDING', (0,0), (-1,-1), 5),
        ]))
        return t

    # 1. Auth & Users
    story.append(Paragraph("A. Authentication & Account Management", h2_style))
    story.append(make_table("Auth", [
        ("POST", "/users/send-otp", "Public", "JSON: <code>{\"email\": \"...\"}</code> &bull; Sends 6-digit OTP cached in Redis for 10 min."),
        ("POST", "/users/register", "Public", "JSON: <code>{\"name\", \"email\", \"phonenumber\", \"password\", \"otp\", \"role\"}</code> &bull; Creates account."),
        ("POST", "/users/login", "Public", "JSON: <code>{\"email\", \"password\"}</code> &bull; Returns accessToken & sets HTTP-only cookies."),
        ("POST", "/users/refresh-token", "Public", "Cookie / Body: <code>refreshToken</code> &bull; Rotates and issues fresh access token."),
        ("POST", "/users/logout", "Bearer JWT", "Invalidates user session and clears token cookies."),
        ("GET", "/users/me", "Bearer JWT", "Returns sanitized user profile of authenticated user."),
        ("PATCH", "/users/profile", "Bearer JWT", "JSON: <code>{\"name\", \"phonenumber\", \"department\"}</code> &bull; Updates personal info."),
        ("PATCH", "/users/avatar", "Bearer JWT", "Multipart: <code>profilePicture</code> (image file) &bull; Uploads avatar to Cloudinary."),
        ("POST", "/users/onboard-coordinator", "Bearer JWT", "JSON: <code>{\"eventId\", \"invitationCode\", \"bankDetails\": {...}}</code> &bull; Activates coordinator.")
    ]))
    story.append(Spacer(1, 8))

    # 2. Events & Management
    story.append(Paragraph("B. Events, Rulebooks & AI Knowledge Base", h2_style))
    story.append(make_table("Events", [
        ("GET", "/events", "Public", "Query: <code>?page=1&limit=10&status=Upcoming&category=Other</code> &bull; Cached event list."),
        ("GET", "/events/:id", "Public", "URL Param: <code>:id</code> &bull; Returns event logistics, rules, fee, and coordinators."),
        ("POST", "/events", "Faculty / Admin", "Multipart: <code>title, description, category, venue, dates, rules, banner</code> &bull; Creates event."),
        ("PUT", "/events/:id", "Faculty / Admin", "Multipart: Updated event fields &bull; Automatically triggers re-sync in vector store."),
        ("POST", "/events/:id/ai-documents", "Faculty / Coord", "Multipart: <code>document</code> (PDF) &bull; Vectorizes rulebook into Qdrant Cloud."),
        ("POST", "/events/:id/ai-sync", "Faculty / Coord", "Re-indexes event rules, budget, and metadata into Qdrant vector store."),
        ("POST", "/events/:id/coordinators", "Faculty In-Charge", "JSON: <code>{\"studentEmail\": \"...\"}</code> &bull; Generates invitation code for coordinator.")
    ]))
    story.append(Spacer(1, 8))

    # 3. AI RAG & Operations Agent
    story.append(Paragraph("C. AI Intelligence (Student RAG & Operations Copilot)", h2_style))
    story.append(make_table("AI", [
        ("POST", "/ai/rag/chat", "Public / Student", "JSON: <code>{\"eventId\": \"...\", \"query\": \"...\"}</code> &bull; Guardrailed hybrid retrieval with PII filter."),
        ("POST", "/ai/agent/query", "Faculty / Coord", "JSON: <code>{\"eventId\": \"...\", \"query\": \"...\", \"threadId\": \"...\"}</code> &bull; LangGraph ReAct ERP agent.")
    ]))
    story.append(Spacer(1, 8))

    # 4. Event-Day Operations
    story.append(Paragraph("D. Event-Day QR Gate Entrance & Meal Distribution", h2_style))
    story.append(make_table("Operations", [
        ("POST", "/events/:id/load-event-data", "Faculty / Coord", "Pre-warms confirmed teams into Redis sets for < 3ms event-day scans."),
        ("GET", "/events/:id/event-day-data", "Faculty / Coord", "Returns live gate attendance and pending counts directly from Redis RAM."),
        ("POST", "/teams/check-in", "Coordinator / Faculty", "JSON: <code>{\"qrData\": \"...\"}</code> &bull; Scans entrance pass, verifies HMAC, marks gate check-in."),
        ("POST", "/teams/scan-food", "Coordinator / Faculty", "JSON: <code>{\"qrData\": \"...\", \"slotId\": \"lunch\"}</code> &bull; Atomic Redis write-behind meal distribution.")
    ]))
    story.append(Spacer(1, 8))

    # 5. Teams & Expenses
    story.append(Paragraph("E. Teams, Passes & Financial Expenses", h2_style))
    story.append(make_table("Teams & Finance", [
        ("POST", "/teams/register", "Student", "JSON: <code>{\"eventId\", \"teamName\", \"transactionId\", \"members\": [...]}</code> &bull; Signs up team."),
        ("GET", "/teams/my-teams", "Student", "Returns user's registered teams with cryptographic QR code pass data."),
        ("GET", "/teams/event/:eventId", "Faculty / Coord", "Returns complete attendee roster with check-in and food claim statuses."),
        ("POST", "/expenses", "Coordinator / Faculty", "Multipart: <code>eventId, category, amount, receipt</code> &bull; Submits out-of-pocket invoice bill."),
        ("PATCH", "/expenses/:id/status", "Faculty / Principal", "JSON: <code>{\"status\": \"Approved\" | \"Rejected\"}</code> &bull; Audits and approves reimbursement.")
    ]))
    story.append(Spacer(1, 8))

    # 6. Direct Python Microservice
    story.append(Paragraph("F. Python AI Microservice Direct Endpoints (Port 8001)", h2_style))
    story.append(make_table("Python Microservice", [
        ("GET", "/health", "Public", "Service health check returning <code>{\"status\": \"ok\"}</code>."),
        ("POST", "/api/documents/upload-pdf", "Internal / Gateway", "Multipart: <code>file</code> (PDF), <code>event_id</code> &bull; Chunks and indexes PDF into Qdrant."),
        ("POST", "/api/documents/sync-event", "Internal / Gateway", "JSON: <code>{\"event_id\": \"...\"}</code> &bull; Syncs MongoDB event metadata to Qdrant."),
        ("POST", "/api/rag/chat", "Internal / Gateway", "JSON: <code>{\"event_id\", \"query\"}</code> &bull; Executes hybrid search + Groq LLM answer."),
        ("POST", "/api/agent/query", "Internal / Gateway", "JSON: <code>{\"event_id\", \"query\", \"thread_id\"}</code> &bull; Executes LangGraph agent.")
    ]))
    story.append(Spacer(1, 10))

    # =========================================================================
    # PART 3: POSTMAN ROLE TEST CASES
    # =========================================================================
    story.append(Paragraph("3. Role-Based Postman Step-by-Step Test Suites", h1_style))
    story.append(Paragraph("Follow these exact steps in Postman to test each user role end-to-end.", subtitle_style))
    story.append(Spacer(1, 4))

    def make_card(title, steps):
        content = [[Paragraph(f"<b>{title}</b>", h2_style)]]
        step_paragraphs = []
        for s in steps:
            step_paragraphs.append(f"<b>Step {s[0]}: {s[1]}</b><br/>"
                                   f"&bull; <b>Route:</b> <code>{s[2]} {s[3]}</code><br/>"
                                   f"&bull; <b>Payload:</b> <code>{s[4]}</code><br/>"
                                   f"&bull; <b>Verification:</b> <font color='#276749'>{s[5]}</font><br/>")
        content.append([Paragraph("<br/>".join(step_paragraphs), body_style)])
        t = Table(content, colWidths=[540])
        t.setStyle(TableStyle([
            ('BACKGROUND', (0,0), (-1,0), colors.HexColor('#F7FAFC')),
            ('BACKGROUND', (0,1), (-1,-1), colors.HexColor('#FFFFFF')),
            ('BOX', (0,0), (-1,-1), 1, colors.HexColor('#CBD5E0')),
            ('TOPPADDING', (0,0), (-1,-1), 6),
            ('BOTTOMPADDING', (0,0), (-1,-1), 6),
            ('LEFTPADDING', (0,0), (-1,-1), 8),
            ('RIGHTPADDING', (0,0), (-1,-1), 8),
        ]))
        return t

    story.append(make_card("Student Test Suite (Public & Participant)", [
        (1, "Request Verification OTP", "POST", "/users/send-otp", '{"email": "student@jnnce.ac.in"}', "Expect 200 OK & OTP stored in Redis for 10 minutes."),
        (2, "Complete Registration", "POST", "/users/register", '{"name": "Arjun", "email": "student@jnnce.ac.in", "phonenumber": "+919845012345", "collegename": "jnnce", "password": "Password@123", "role": "student", "otp": "123456"}', "Expect 201 Created & user document created."),
        (3, "Login & Extract JWT", "POST", "/users/login", '{"email": "student@jnnce.ac.in", "password": "Password@123"}', "Expect 200 OK & save accessToken into Postman {{token}}."),
        (4, "Ask AI Event Assistant", "POST", "/ai/rag/chat", '{"eventId": "{{eventId}}", "query": "What is the team size and registration fee?"}', "Expect 200 OK & grounded answer from Qdrant."),
        (5, "Register Team for Event", "POST", "/teams/register", '{"eventId": "{{eventId}}", "teamName": "CyberKnights", "transactionId": "123456789012", "members": [{"name": "Arjun", "email": "student@jnnce.ac.in", "phonenumber": "+919845012345"}]}', "Expect 201 Created & digital QR pass issued.")
    ]))
    story.append(Spacer(1, 8))

    story.append(make_card("Faculty In-Charge Test Suite (Organizer)", [
        (1, "Faculty Login", "POST", "/users/login", '{"email": "faculty@jnnce.ac.in", "password": "Password@123"}', "Save token to Postman {{facultyToken}}."),
        (2, "Create College Event", "POST", "/events", '{"title": "HackJNNCE 2026", "category": "Other", "department": "AIML", "venue": "Lab 4", "startDate": "2026-12-10", "registrationFee": 350, "maxParticipants": 100}', "Expect 201 Created & auto-trigger vectorization."),
        (3, "Upload Rulebook PDF to AI", "POST", "/events/{{eventId}}/ai-documents", 'Form-Data: document=@rulebook.pdf', "Expect 200 OK & chunks indexed into Qdrant Cloud."),
        (4, "Invite Student Coordinator", "POST", "/events/{{eventId}}/coordinators", '{"studentEmail": "coord@jnnce.ac.in"}', "Expect 200 OK & invitationCode generated."),
        (5, "Pre-warm Redis for Event-Day", "POST", "/events/{{eventId}}/load-event-data", 'None (Headers: Authorization)', "Expect 200 OK & attendee snapshot in Redis RAM."),
        (6, "Query Operations Agent Copilot", "POST", "/ai/agent/query", '{"eventId": "{{eventId}}", "query": "Give me an overview of confirmed teams and budget status"}', "Expect 200 OK & deterministic database overview.")
    ]))
    story.append(Spacer(1, 8))

    story.append(make_card("Student Coordinator Test Suite (Desk Operations)", [
        (1, "Coordinator Login", "POST", "/users/login", '{"email": "coord@jnnce.ac.in", "password": "Password@123"}', "Save token to Postman {{coordToken}}."),
        (2, "Onboard with Bank Details", "POST", "/users/onboard-coordinator", '{"eventId": "{{eventId}}", "invitationCode": "INV-123456", "bankDetails": {"accountHolderName": "Pooja", "accountNumber": "123456789012", "ifscCode": "SBIN0001234", "bankName": "SBI JNNCE Branch"}}', "Expect 200 OK & status set to Active."),
        (3, "View Live Attendance Metrics", "GET", "/events/{{eventId}}/event-day-data", 'None', "Expect 200 OK with checkedInCount & pendingCount from Redis."),
        (4, "Scan Gate Entrance QR", "POST", "/teams/check-in", '{"qrData": "{{signed_qr_payload}}"}', "Expect 200 OK & instant gate check-in."),
        (5, "Scan Food Token (Write-Behind)", "POST", "/teams/scan-food", '{"qrData": "{{signed_qr_payload}}", "slotId": "lunch"}', "Expect 200 OK on first scan; expect 400 Bad Request on second scan (already claimed).")
    ]))

    doc.build(story, canvasmaker=NumberedCanvas)
    print(f"Master API Guide PDF successfully built: {filename}")


if __name__ == "__main__":
    out_file = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "EventHub_API_Endpoints_and_Testing_Guide.pdf")
    build_pdf(out_file)
