import { Router } from 'express';
import { requireAuth, requireRole } from '../shared/auth/auth.middleware.js';
import { categoryRouter } from './categories/category.routes.js';
import { dashboardRouter } from './dashboards/dashboard.routes.js';
import { ordersAdminRouter } from './orders/orders-admin.routes.js';
import { posSalesLogRouter } from './pos-sales/pos-sales-log.routes.js';
import { productRouter } from './products/product.routes.js';
import { staffRouter } from './staffs/staff.routes.js';
import { stockRouter } from './stock/stock.routes.js';
import { variantRouter } from './variants/variant.routes.js';
import { paymentSettingsRouter } from './payment-settings/payment-settings.routes.js';
import { adminCustomerRouter } from './customers/customer.routes.js';
import { membershipTierRouter } from './membership-tiers/membership-tier.routes.js';
import { promotionRouter } from './promotions/promotion.routes.js';
import { importRouter } from './imports/import.routes.js';
import { adminSiteImageRouter } from './site-images/site-image.routes.js';
import { adminSiteThemeRouter } from './site-theme/site-theme.routes.js';
import { adminSiteTextRouter } from './site-text/site-text.routes.js';

export const adminRouter = Router();

adminRouter.use(requireAuth, requireRole(['admin']));

adminRouter.use('/staffs', staffRouter);
adminRouter.use('/categories', categoryRouter);
adminRouter.use('/products', productRouter);
adminRouter.use('/variants', variantRouter);
adminRouter.use('/stock', stockRouter);
adminRouter.use('/orders', ordersAdminRouter);
adminRouter.use('/pos-sales', posSalesLogRouter);
adminRouter.use('/dashboards', dashboardRouter);
adminRouter.use('/payment-settings', paymentSettingsRouter);
adminRouter.use('/customers', adminCustomerRouter);
adminRouter.use('/membership-tiers', membershipTierRouter);
adminRouter.use('/sale-campaigns', promotionRouter);
adminRouter.use('/imports', importRouter);
adminRouter.use('/site-images', adminSiteImageRouter);
adminRouter.use('/site-theme', adminSiteThemeRouter);
adminRouter.use('/site-texts', adminSiteTextRouter);
