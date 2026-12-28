import { prisma } from '../../configs/database.config.js';
import { AppError } from '../../shared/errors/app-error.js';
import { normalizeEmail, normalizeNepalPhone, resolvedDob } from '../../shared/customers/customer.service.js';
import type { CustomerCorrection } from '../../shared/customers/customer.schemas.js';

export async function correct(id: string, input: CustomerCorrection) {
  const birthday = input.dob && input.dobCalendar ? resolvedDob({ dob: input.dob, dobCalendar: input.dobCalendar }) : {};
  const profile = await prisma.customerProfile.findUnique({ where: { id } });
  if (!profile) throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
  const phone = normalizeNepalPhone(input.phone);
  const email = input.email ? normalizeEmail(input.email) : undefined;
  const conflict = await prisma.customerProfile.findFirst({ where: { id: { not: id }, OR: [{ normalizedPhone: phone }, ...(email ? [{ normalizedEmail: email }] : [])] } });
  if (conflict) throw new AppError(409, 'CUSTOMER_IDENTITY_CONFLICT', 'Phone or email belongs to another customer');
  return prisma.customerProfile.update({ where: { id }, data: { fullName: input.fullName, normalizedPhone: phone, ...(email ? { normalizedEmail: email } : {}), ...birthday, state: 'active' } });
}
