-- Create Admin User Directly
-- Run this in PostgreSQL

-- Replace the placeholder with a bcrypt hash (12 rounds) of your own password.
-- Never commit a real password or hash. `npm run create-admin` does this for you.
INSERT INTO users (email, password_hash, role, is_active, created_at, updated_at)
VALUES (
  'admin@talesofaneria.com',
  '<bcrypt hash>',
  'admin',
  1,
  NOW(),
  NOW()
);
