import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL;
const secretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY;

export const isSupabaseConfigured = () => {
  return Boolean(
    supabaseUrl &&
    !supabaseUrl.includes('your-project') &&
    (secretKey || publishableKey)
  );
};

export const hasSupabaseAdmin = () => Boolean(isSupabaseConfigured() && secretKey);

// Privileged admin client (only initialized when a service_role/secret key is configured)
export const supabaseAdmin = hasSupabaseAdmin()
  ? createClient(supabaseUrl, secretKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    })
  : null;

// Standard client (admin-capable when secretKey exists, otherwise anon-scoped public client)
export const supabase = supabaseAdmin
  ? supabaseAdmin
  : isSupabaseConfigured() && publishableKey
  ? createClient(supabaseUrl, publishableKey)
  : null;

// Public client for operations on behalf of public / anon context
export const supabasePublic = isSupabaseConfigured() && publishableKey
  ? createClient(supabaseUrl, publishableKey)
  : null;
