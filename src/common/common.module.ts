import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { InternalAuthGuard } from './guards';
import { TokenEncryptionService, LinearTokenService, JiraTokenService } from './services';

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    TokenEncryptionService,
    LinearTokenService,
    JiraTokenService,
    {
      provide: APP_GUARD,
      useClass: InternalAuthGuard,
    },
  ],
  exports: [TokenEncryptionService, LinearTokenService, JiraTokenService],
})
export class CommonModule {}
