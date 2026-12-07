import { createWorkbookExport } from './handler.js';

Deno.serve(createWorkbookExport({
  supabaseUrl: Deno.env.get('SUPABASE_URL') || '',
  serviceRoleKey: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '',
}));
