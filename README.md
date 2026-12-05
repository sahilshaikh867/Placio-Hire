# Nexo-Hire | Student & Fresher Jobs Portal
**Powered by PlacioBridge Technologies LLP**

A modern full-stack career and campus recruitment portal designed for students and fresh graduates, customized for **PlacioBridge Technologies LLP** ([placiobridge.com](https://placiobridge.com)).

---

## About PlacioBridge Technologies LLP
- **Headquarters**: Office number 125, 1st floor, Sunshine Joy Complex, Pawale Plaza, Main Pirangut Stand, Pune - 412115, Maharashtra, India
- **Email**: [ceo@placiobridge.com](mailto:ceo@placiobridge.com)
- **Phone**: [+91 89284 67499](tel:+918928467499)
- **Website**: [https://placiobridge.com](https://placiobridge.com)
- **Core Domains**: Custom Software & Web Engineering, Cloud Architecture & DevOps, Applied AI Automation, Multi-Tenant SaaS Modernization, Placio Smart Campus EdTech Platform (2,000+ students trained and placed).

---

## Features
- **Hero Artwork**: Circular orbital frame with ambient glow, rotating dashed rings, and elevated HR manager PNG cutout with floating stats cards (`2,000+ Placed` & `Verified by PlacioBridge`).
- **Student Portal**: Free registration, login, and one-click application submission with status tracking (`Applied`, `Under Review`, `Shortlisted`, `Rejected`, `Hired`).
- **Search & Filters**: Search across roles by skills (`React`, `Next.js`, `Python`, `Cloud & DevOps`, `Applied AI`, `Docker`) and job types (Full-time, Internship, Part-time, Contract).
- **PlacioBridge Verified Roles**: Pre-seeded with authentic engineering roles from PlacioBridge Technologies LLP.
- **Dedicated Company Views**:
  - `#/how`: Transparent 3-phase hiring workflow.
  - `#/about`: Company background, tech tracks, and mission.
  - `#/contact`: Interactive inquiry form with live Pune headquarters address, phone, and direct email.
  - Global 4-column footer with quick links and company credentials.
- **Admin Control Center**: Job posting CRUD, applicant pipeline review with status updates, and live platform statistics.
- **Database & Storage**: Native **PostgreSQL** (`database/migrations/01..04` + `npm run migrate`), bcrypt + JWT auth, and PostgreSQL file vault (`public.stored_files`) with private HMAC-signed resume downloads.

---

## Quick Start

### 1. Configure PostgreSQL & Environment
Copy `.env.example` to `.env` and set `DATABASE_URL` (e.g. `postgresql://postgres:<password>@localhost:5432/nexohire`) and a strong random `JWT_SECRET`.

### 2. Install, Migrate & Build
```bash
npm install
npm run migrate
npm run build
```

### 3. Start Application
```bash
npm start
```
Open **`http://localhost:8080`** in your browser.

### 4. Development & Security Testing
```bash
npm run dev
npm run test:security
```
Open **`http://localhost:5173`** (Vite proxies API calls to port 8080).

---

## Administrator Access
Authorized administrator emails (maximum 3 active admins enforced by database trigger) are configured in `ADMIN_EMAILS` / `public.admin_users` (`sahilshaikhcse@gmail.com`, `admin@placiobridge.com`, `ceo@placiobridge.com`) and authenticate via single-use email OTP.
