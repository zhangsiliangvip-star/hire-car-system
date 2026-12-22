export type AccountRole = "admin" | "user" | "company" | "guest";

export const accountRoleLabels: Record<AccountRole, string> = {
  admin: "管理员", user: "普通用户", company: "公司账号", guest: "访客账号",
};

export function canViewAllRegions(role: AccountRole) {
  return role === "admin" || role === "guest";
}

export function canManageBusiness(role: AccountRole) {
  return role !== "guest";
}

export function canViewCompanyFinances(role: AccountRole) {
  return role === "admin" || role === "company" || role === "guest";
}

export function canManageCompanyFinances(role: AccountRole) {
  return role === "admin" || role === "company";
}

export function companyAccountMatches(role: AccountRole, companyId: string | null | undefined) {
  return role !== "company" || Boolean(companyId);
}
