@'
# Beauty Hub Constitution

## 1. Data integrity

Changes to bookings, schedules, and services MUST preserve existing records, their meaning, and established business invariants. Conflicts with existing bookings MUST be detected and handled explicitly. Operations involving related data MUST avoid partial or inconsistent state. A failed secondary operation MUST NOT incorrectly report the primary operation as failed or cause duplicate execution.

## 2. Clear and actionable feedback

Errors MUST explain the cause, consequences, and recovery path where relevant. Users MUST receive an accurate indication of whether an operation succeeded, failed, or is still pending. Critical warnings for the master MUST be visible in the application interface and MUST NOT be disguised as ordinary Telegram notifications.

## 3. Accessible and responsive interface

User-facing interfaces MUST follow the project-level `AGENTS.md` requirements for accessibility, keyboard operation, focus management, touch targets, responsive layouts, reduced motion, and performance. MUST, SHOULD, and NEVER requirements MUST retain their respective levels of obligation.

## 4. Security boundaries

Changes MUST preserve existing authentication, authorization, and Row Level Security boundaries. Access controls MUST NOT be weakened to simplify implementation. Privileged operations MUST NOT be exposed to browser clients. Security-sensitive changes MUST include verification of access boundaries.

## 5. Minimal and reviewable changes

Prefer the smallest change that correctly solves the approved task. Avoid unrelated refactors and preserve existing behavior unless a change is explicitly required and agreed. Changes MUST be reviewable and their impact on existing functionality MUST be understood.

## 6. Controlled operational changes

Direct or manual database changes, schema modifications, migrations, Supabase Edge Functions, secrets, environment variables, Vercel configuration, and deployments REQUIRE separate explicit approval. Normal application data operations that are part of an approved feature are not subject to separate approval solely because they write data. Git commit, push, merge, and deployment are separate actions and MUST NOT be inferred from approval to prepare code changes.

## 7. Specification-led delivery and verification

New features and material behavior changes MUST have a documented user need and clear acceptance criteria before implementation. Implementation MUST be verified against those criteria, including relevant regression checks. Use the repository's Spec Kit workflow proportionately; do not create retrospective specifications for the entire existing application. Testing MUST be proportionate to the risk and impact of the change.
'@ | Set-Content -LiteralPath ".specify\memory\constitution.md" -Encoding utf8