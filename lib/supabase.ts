import { createClient, SupabaseClient } from '@supabase/supabase-js';

function cleanEnv(value?: string): string {
    return (value ?? '').trim().replace(/^['"]|['"]$/g, '');
}

let _supabase: SupabaseClient | null = null;

function getSupabaseClient(): SupabaseClient {
    if (_supabase) return _supabase;

    const supabaseUrl = cleanEnv(process.env.NEXT_PUBLIC_SUPABASE_URL);
    const supabaseAnonKey = cleanEnv(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);

    if (!supabaseUrl || !supabaseAnonKey) {
        throw new Error(
            '❌ ERROR: Supabase credentials are missing!\n\n' +
            'Please set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY in .env.local or Vercel Environment Variables.'
        );
    }

    _supabase = createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
            persistSession: false,
            autoRefreshToken: false,
        },
        db: {
            schema: 'public',
        },
        global: {
            headers: {
                'x-application-name': 'stock-management',
            },
        },
    });

    return _supabase;
}

// Lazy proxy so module evaluation during `next build` (Collecting page data) never crashes
export const supabase = new Proxy({} as SupabaseClient, {
    get(_target, prop, receiver) {
        const client = getSupabaseClient();
        const value = Reflect.get(client, prop, client);
        return typeof value === 'function' ? value.bind(client) : value;
    },
});

// Helper function to handle Supabase errors
export function handleSupabaseError(error: any, context: string) {
    console.error(`Supabase Error [${context}]:`, error);
    throw new Error(`Database error: ${error.message || 'Unknown error'}`);
}
