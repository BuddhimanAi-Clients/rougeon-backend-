import { Router } from 'express';
import { addressRouter } from './addresses/address.routes.js';
import { cartRouter } from './cart/cart.routes.js';
import { categoryRouter } from './categories/category.routes.js';
import { checkoutRouter } from './checkout/checkout.routes.js';
import { orderRouter } from './orders/order.routes.js';
import { wishlistRouter } from './wishlist/wishlist.routes.js';
import { paymentRouter } from './payments/payment.routes.js';
import { saleRouter } from '../shared/promotions/sale.routes.js';
import { webCustomerRouter } from './customers/customer.routes.js';
import { siteImageRouter } from '../shared/site-images/site-image.routes.js';
import { siteThemeRouter } from '../shared/site-theme/site-theme.routes.js';
import { siteTextRouter } from '../shared/site-text/site-text.routes.js';

export const webRouter = Router();

webRouter.use('/categories', categoryRouter);
webRouter.use('/sales', saleRouter);
webRouter.use('/site-images', siteImageRouter);
webRouter.use('/site-theme', siteThemeRouter);
webRouter.use('/site-texts', siteTextRouter);
webRouter.use('/cart', cartRouter);
webRouter.use('/wishlist', wishlistRouter);
webRouter.use('/addresses', addressRouter);
webRouter.use('/checkout', checkoutRouter);
webRouter.use('/orders', orderRouter);
webRouter.use('/orders', paymentRouter);
webRouter.use('/customers', webCustomerRouter);
