import { Module } from '@nestjs/common';
import { LinearApiService } from './linear-api.service';
import { LinearInternalController } from './linear-internal.controller';
import { ProjectsInternalController } from '../internal/projects-internal.controller';
import { LinearSyncService } from './linear-sync.service';
import { LinearUserMatcherService } from './linear-user-matcher.service';
import { LinearController, TaskLinearController } from './linear.controller';

/**
 * Linear Module
 *
 * Handles Linear API operations and task syncing.
 *
 * Note: OAuth is now handled by the gateway's LinearModule.
 * This module handles:
 * - Linear API operations (teams, issues, comments)
 * - Task-to-Linear sync
 * - User matching
 * - Internal API for agent tools
 */
@Module({
  controllers: [LinearController, TaskLinearController, LinearInternalController, ProjectsInternalController],
  providers: [LinearApiService, LinearUserMatcherService, LinearSyncService],
  exports: [LinearApiService, LinearUserMatcherService, LinearSyncService],
})
export class LinearModule {}
