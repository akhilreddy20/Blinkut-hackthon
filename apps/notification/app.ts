import { Module } from '@nestjs/common';
import { CoreModule, createApp } from '../../libs/common/http';

@Module({ imports: [CoreModule.forService('svc_notification')], controllers: [] })
class NotificationModule {}

export const createNotification = () => createApp(NotificationModule);
