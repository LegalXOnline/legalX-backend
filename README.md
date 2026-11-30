# LegalX Backend

The backend API service for the LegalX Online platform. Built with Express, TypeScript, and Supabase.

## Architecture

- **Runtime**: Node.js
- **Framework**: Express.js
- **Language**: TypeScript
- **Database**: PostgreSQL (Supabase)
- **Payments**: Razorpay
- **Emails**: Resend

## Setup Instructions

1. Install dependencies:
```bash
npm install
```

2. Environment Variables
Create a `.env` file in the root directory and configure the following variables (see `.env.example`):
```
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RESEND_API_KEY=
ADMIN_EMAIL=
ALLOWED_ORIGINS=
PORT=4000
NODE_ENV=development
```

3. Database Setup
Run the files in `migrations/` in timestamp order — see `migrations/README.md`.
They are the schema; there is no single-file alternative.

There used to be a `schema.sql` alongside them and this section told you to run
it. It had drifted badly: thirty tables against the migrations' forty-six, ten
of them since dropped as dead, and an RLS policy reading

    CREATE POLICY "Lawyer profiles are publicly readable"
      ON lawyer_profiles FOR SELECT USING (true);

which exposes every column of every profile — bar number, PAN, GST, UPI — to
anyone holding the publishable key, the one that ships inside the Android app.
Running it would have undone the lockdown in `20261126000001`. It is gone
rather than corrected, because two definitions of one schema is the problem.

4. Start the Development Server:
```bash
npm run dev
```

## Available Scripts

- `npm run dev`: Starts the development server using tsx in watch mode.
- `npm run build`: Compiles TypeScript source files into the dist directory.
- `npm start`: Runs the compiled production build.

## Core Routes

- `/api/leads`: Lead capture and email notifications
- `/api/applications`: Service document submission and data processing
- `/api/payment`: Razorpay order creation and cryptographic verification
