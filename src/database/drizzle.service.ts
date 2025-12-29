import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { getPool, closePool } from './pool';
import * as schema from './schema';

@Injectable()
export class DrizzleService implements OnModuleDestroy {
  public readonly db: NodePgDatabase<typeof schema>;

  constructor() {
    const pool = getPool();
    this.db = drizzle(pool, { schema });
  }

  async onModuleDestroy() {
    await closePool();
  }
}
