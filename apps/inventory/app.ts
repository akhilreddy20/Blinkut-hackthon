import { Module, Controller, Get, Post } from '@nestjs/common';
import { CoreModule, createApp } from '../../libs/common/http';
import { notImplemented } from '../../libs/common/stub';

@Controller('internal')
class InventoryController {
  @Post('reservations')
  reserve() {
    return notImplemented(2);
  }
}

@Module({ imports: [CoreModule.forService('svc_inventory')], controllers: [InventoryController] })
class InventoryModule {}

export const createInventory = () => createApp(InventoryModule);
