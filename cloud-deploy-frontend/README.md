# Frontend Notes

The main project setup guide lives in the repository root `README.md`.

This frontend is a React + Vite application that communicates with the backend through `/api`.

## Run the frontend

```bash
npm install
npm run dev
```

## API expectation

The UI expects the backend to expose routes under `/api`, including authentication, password reset, deployment, and GitHub integration flows.

## Password reset flow

The frontend includes screens for:

- Registration
- Login
- Forgot password
- OTP verification and password reset

The actual OTP generation, delivery, verification, and password update are handled by the backend.

## Security reminder

Never place real SMTP passwords, GitHub tokens, AWS keys, or other secrets in this README or in frontend source files. Use environment variables on the backend instead.
