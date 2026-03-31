import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { InternalAuthGuard } from './guards';
import { TokenEncryptionService, LinearTokenService } from './services';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    TokenEncryptionService,
    LinearTokenService,
    {
      provide: APP_GUARD,
      useClass: InternalAuthGuard,
    },
  ],
  exports: [TokenEncryptionService, LinearTokenService],
})
export class CommonModule {}
