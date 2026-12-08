---
name: Standalone offline warehouse
description: User's deployment requirement for the warehouse desktop application.
---

The user requested: «حول هذا النظام الى تطبيق ويندوز مستقل يعمل محليا بقاعدة بيانات محلية بدون خادم ربلت او انترنت وجهز ملف تثبيت وتشغيل مستقل».

**Why:** The existing desktop client needed a central server and did not meet the requested independent deployment.

**How to apply:** Treat a Windows shell around a hosted website as insufficient. Include the interface and runtime dependencies, keep durable data on the device, and verify initialization, stock operations, persistence after restart, and operation without internet. Do not assume an empty local database contains existing hosted inventory or delete/convert hosted data as part of packaging.

Local SQLite restoration is device-only: «لا يغيّر هذا أي بيانات أو نسخ في Replit».

**Why:** The user explicitly scoped recovery to the local installation, not the hosted warehouse or its backups.

**How to apply:** Keep destructive local recovery in the desktop trust boundary. Verify it on disposable local data; do not start hosted migrations or reuse hosted backups as a recovery test.
