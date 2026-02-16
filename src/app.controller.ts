import { Controller, Get } from '@nestjs/common';
import { Public } from './common';

@Controller()
export class AppController {
  @Public()
  @Get('health')
  health(): { status: string; service: string; timestamp: string } {
    return {
      status: 'ok',
      service: 'task-management-service',
      timestamp: new Date().toISOString(),
    };
  }

  @Public()
  @Get('ready')
  ready(): { status: string } {
    return { status: 'ready' };
  }
}
