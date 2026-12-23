import "server-only";

import type { AccountProfile } from "@/lib/domain";
import { createClient } from "@/lib/supabase/server";
import { isDriverPwaEnabled } from "@/lib/driver/test-runtime";

export async function getAuthenticatedProfile() {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError && authError.name !== "AuthSessionMissingError") {
    throw new Error(`Failed to verify authenticated user: ${authError.message}`);
  }
  if (!user) {
    return { supabase, user: null, profile: null };
  }

  if (isDriverPwaEnabled()) {
    const { data: isStaff, error: staffError } = await supabase.rpc("is_staff");
    if (staffError) {
      throw new Error(`Failed to verify staff identity: ${staffError.message}`);
    }
    if (isStaff !== true) {
      return { supabase, user, profile: null };
    }
  }

  const { data, error } = await supabase
    .from("profiles")
    .select("id, email, full_name, company, company_id, position, region_id, role, email_confirmed")
    .eq("id", user.id)
    .single();

  if (error) {
    throw new Error(`Failed to load authenticated profile: ${error.message}`);
  }

  const profile: AccountProfile = {
    id: data.id,
    email: data.email,
    fullName: data.full_name,
    company: data.company,
    companyId: data.company_id,
    position: data.position,
    regionId: data.region_id,
    role: data.role,
    emailConfirmed: data.email_confirmed,
  };

  return { supabase, user, profile };
}

export async function canAccessCompanyOrder(supabase: Awaited<ReturnType<typeof createClient>>, profile: AccountProfile, orderId: string) {
  if (profile.role !== "company") return true;
  const { data, error } = await supabase.from("orders").select("id").eq("id", orderId).maybeSingle();
  if (error) throw error;
  return Boolean(data);
}
