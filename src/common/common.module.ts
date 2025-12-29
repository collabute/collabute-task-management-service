import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { InternalAuthGuard } from './guards';
import { TokenEncryptionService } from './services';

@Global()
@Module({
  providers: [
    TokenEncryptionService,
    {
      provide: APP_GUARD,
      useClass: InternalAuthGuard,
    },
  ],
  exports: [TokenEncryptionService],
})
export class CommonModule {}
