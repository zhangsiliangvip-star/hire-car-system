import type { AuditedRecord } from "@/lib/audit";
import type { DriverBank } from "@/lib/driver-bank";
import type { AccountRole } from "@/lib/account-access";
export type { AccountRole } from "@/lib/account-access";

export type OrderStatus =
  | "仮予約"
  | "予約確定"
  | "運行中"
  | "完了"
  | "キャンセル";

export type ActiveView =
  | "calendar"
  | "orders"
  | "operations"
  | "orderFinance"
  | "advanceReview"
  | "noOrderAdvances"
  | "driverFinance"
  | "driverPayments"
  | "vehicleFinance"
  | "balance"
  | "login"
  | "audit"
  | "advanceReviewHistory"
  | "drivers"
  | "vehicles"
  | "sources"
  | "companies";

export type CalendarVehicleFilter = "all" | "alphard" | "hiace" | "tesla" | "external";

export type OrderFinance = {
  driver: string;
  driverPaymentType?: "wage" | "company_advance";
  vehicle: string;
  vehiclePlate: string;
  vehicleOverride?: boolean;
  tripSummary: string;
  dailyFare: number;
  etcCompanyReport: number;
  etcTripReport: number;
  fuelCost: number;
  fuelConsumption: number;
  driverAdvanceCompanyReport: number;
  driverAdvanceTripReport: number;
  companyAdvanceCompanyReport: number;
  externalDriverFee?: number;
  companyAdvancePaymentMethod?: "" | "paypay" | "微信" | "支付宝" | "口座";
  companyAdvancePaymentStatus?: "" | "已完成" | "未完成";
  companyAdvancePaymentNote?: string;
  companyAdvanceTripReport: number;
  driverOvertimeHours: number;
  driverOvertimeRate: number;
  driverOvertimeFee: number;
  overtimeRequestAmount?: number;
  overtimeRequestRate?: number;
  driverWageMode: "fixed" | "percentage";
  driverWagePercentage: 50 | 60 | 70;
  driverWage: number;
  driverBonusWage: number;
};

export type OrderFinanceByDate = Record<string, OrderFinance>;

export type Order = AuditedRecord & {
  id: string;
  regionId?: string;
  importBatchId?: string | null;
  importBatchIndex?: number | null;
  splitGroupId?: string | null;
  vehicle: string;
  vehiclePlate: string;
  date: string;
  endDate: string;
  offDates: string[];
  customer: string;
  phone: string;
  pickup: string;
  destination: string;
  flightNumber: string;
  time: string;
  status: OrderStatus;
  notes: string;
  driver: string;
  orderSource: string;
  company: string;
  salesRep: string;
  orderPrice: number;
  accountingStatus: "未完成" | "完成核算";
  invoiceStatus: "未完成" | "已完成";
  invoiceSentDate: string;
  depositMethod: "" | "口座入金" | "现金入金" | "現金入金";
  depositDate: string;
  accountingAssignee: string;
  financeNote: string;
  financeByDate: OrderFinanceByDate;
};

export type OrderDraft = Omit<Order, "id">;

export type Driver = AuditedRecord & Partial<DriverBank> & {
  id: string;
  regionId?: string;
  name: string;
  reading: string;
  address?: string;
  postalCode?: string;
  employmentStatus?: "在職" | "休暇" | "離職";
  employmentType?: "常勤" | "非常勤";
  companyName?: string;
  phone: string;
  wechat: string;
  whatsapp: string;
  licenseExpiry: string;
  personalSlogan: string;
};

export type DriverDraft = Omit<Driver, "id">;

export type VehicleStatus = "运营中" | "停运中";
export type VehicleDisplayStatus = VehicleStatus | "休運";

export type Vehicle = AuditedRecord & {
  id: string;
  regionId?: string;
  name: string;
  plate: string;
  defaultParkingFee: number;
  defaultInsuranceFee: number;
  ownerCompany: string;
  seats: string;
  fuelType: string;
  inspectionExpiry: string;
  liabilityExpiry: string;
  notes: string;
  status: VehicleStatus;
  /** Shared manual calendar position; null means the default generation order. */
  calendarOrder?: number | null;
  showInCalendar?: boolean;
};

export type VehicleDraft = Omit<Vehicle, "id">;

export type VehicleMonthlySupply = {
  description: string;
  amount: number;
};

export type VehicleMonthlyFinance = AuditedRecord & {
  id: string;
  regionId?: string;
  vehicleId: string;
  month: string;
  parkingFee: number;
  insuranceFee: number;
  inspectionFee: number;
  repairFee: number;
  supplies: VehicleMonthlySupply[];
  startOdometer: number | null;
  endOdometer: number | null;
};

export type OrderSource = AuditedRecord & {
  id: string;
  regionId?: string;
  companyName: string;
  shortName?: string;
  contactName: string;
  contactInfo: string;
  address: string;
  color: string;
};

export type OrderSourceDraft = Omit<OrderSource, "id">;

export type Company = AuditedRecord & {
  id: string;
  regionId?: string;
  name: string;
  operationsManager: string;
  maintenanceManager: string;
  phone: string;
  rollCallAddress: string;
  garageAddress: string;
  bankAccount: string;
  taxRegistrationNumber: string;
  sealImage: string;
};

export type CompanyDraft = Omit<Company, "id">;

export type BalanceExpenseItem = AuditedRecord & {
  id: string;
  kind: "expense" | "income";
  regionId?: string;
  companyName: string;
  name: string;
  monthlyAmounts: Record<string, number>;
};

export type DriverWageItem = AuditedRecord & {
  id: string;
  regionId?: string;
  month: string;
  driver: string;
  companyName: string;
  name: string;
  amount: number;
};

export type BatchAddType = "drivers" | "vehicles" | "sources" | "companies";

export type Region = {
  id: string;
  name: string;
};

export type AccountProfile = {
  id: string;
  email: string;
  fullName: string;
  company: string;
  companyId?: string | null;
  position: string;
  regionId: string;
  role: AccountRole;
  emailConfirmed: boolean;
};

export type DashboardData = {
  profile: AccountProfile;
  regions: Region[];
  orders: Order[];
  drivers: Driver[];
  vehicles: Vehicle[];
  orderSources: OrderSource[];
  companies: Company[];
  vehicleMonthlyFinances: VehicleMonthlyFinance[];
  balanceExpenseItems: BalanceExpenseItem[];
  driverWageItems: DriverWageItem[];
  driverWageItemsMigrationPending?: boolean;
};

export type LoginAccount = AccountProfile;

export type CollectionName =
  | "orders"
  | "drivers"
  | "vehicles"
  | "orderSources"
  | "companies"
  | "vehicleMonthlyFinances"
  | "balanceExpenseItems"
  | "driverWageItems";
