import { Module, Controller, Get, Post } from '@nestjs/common';
import { CoreModule, createApp } from '../../libs/common/http';
import { notImplemented } from '../../libs/common/stub';

@Controller('internal')
class CatalogController {
  @Get('stores/:storeId/products')
  products() {
    return notImplemented(4);
  }
}

@Module({ imports: [CoreModule.forService('svc_catalog')], controllers: [CatalogController] })
class CatalogModule {}

export const createCatalog = () => createApp(CatalogModule);
