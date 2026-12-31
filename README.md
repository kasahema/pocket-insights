# PocketInsights PWA (100% Phone-Local iPhone App)

A zero-backend, 100% phone-local Progressive Web App for iPhone:
- **Phone Memory as DB (`IndexedDB`):** All spending history, embeddings, and action items stay on your iPhone. Zero cloud database.
- **Parser-Only Indian Bank / UPI Engine:** Extracts amount, debit/credit, account (`HDFC ••4321`, `ICICI ••9876`, `UPI`), and merchant while ignoring OTPs.
- **Exact Insights:** Today, This Month, By Account, Per Day, Per Month, and By Category.
- **On-Device Embeddings:** Instant zero-MB local semantic search + optional 1-tap `all-MiniLM-L6-v2` (~23 MB) cached directly inside iPhone Safari.
- **Gmail Action Items (Only When Needed):** Connects directly from your browser (`gmail.readonly`), surfaces bills/deadlines/replies, and hides promos/newsletters/OTPs.
- **Apple Shortcuts Support:** Open `https://<your-username>.github.io/<repo>/?sms=<Message>` from an iPhone Shortcuts SMS Automation to log bank/UPI SMS straight into your phone's IndexedDB.

## Install on iPhone
1. Open the GitHub Pages URL in **Safari** on your iPhone.
2. Tap **Share → Add to Home Screen**.
3. Open **PocketInsights** from your Home Screen icon (works offline too).
