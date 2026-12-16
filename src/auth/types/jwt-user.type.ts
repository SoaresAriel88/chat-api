export type JwtUser = {
  id: string;
  sub?: string;
  email?: string;
  tenantId: string;
  purpose?: string;
};
