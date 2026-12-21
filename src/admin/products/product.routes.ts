import { Router } from 'express';
import { validateRequest } from '../../shared/validation/validation.middleware.js';
import { productVariantRouter } from '../variants/variant.routes.js';
import * as productController from './product.controller.js';
import { imageUpload, mediaUploadError } from '../../shared/media/media.middleware.js';
import {
  bulkStatusBodySchema,
  productOrderBodySchema,
  createProductBodySchema,
  imageColorBodySchema,
  renameColorBodySchema,
  listProductsQuerySchema,
  productIdParamsSchema,
  updateProductBodySchema,
} from './product.schemas.js';

export const productRouter = Router();

productRouter.get('/options', productController.catalogOptions);
productRouter.post('/', validateRequest({ body: createProductBodySchema }), productController.createProduct);
productRouter.get('/', validateRequest({ query: listProductsQuerySchema }), productController.listProducts);
productRouter.get('/order', productController.getOrder);
productRouter.put('/order', validateRequest({ body: productOrderBodySchema }), productController.saveOrder);
// Before '/:id' so "status" is never read as a product id.
productRouter.patch('/status', validateRequest({ body: bulkStatusBodySchema }), productController.setStatusBulk);
productRouter.post('/:id/images', validateRequest({ params: productIdParamsSchema }), imageUpload(8 * 1024 * 1024, 20).array('images', 20), mediaUploadError, productController.addImages);
productRouter.patch('/:id/images/:imageId', validateRequest({ params: productIdParamsSchema, body: imageColorBodySchema }), productController.setImageColor);
productRouter.patch('/:id/colors', validateRequest({ params: productIdParamsSchema, body: renameColorBodySchema }), productController.renameColor);
productRouter.delete('/:id/images/:imageId', validateRequest({ params: productIdParamsSchema }), productController.removeImage);
productRouter.use('/:id/variants', productVariantRouter);
productRouter.get('/:id', validateRequest({ params: productIdParamsSchema }), productController.getProduct);
productRouter.patch('/:id', validateRequest({ params: productIdParamsSchema, body: updateProductBodySchema }), productController.updateProduct);
productRouter.delete('/:id', validateRequest({ params: productIdParamsSchema }), productController.archiveProduct);
