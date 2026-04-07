import { Module } from '@nestjs/common';
import { JiraApiService } from './jira-api.service';
import { JiraInternalController } from './jira-internal.controller';
import { JiraSyncService } from './jira-sync.service';
import { JiraUserMatcherService } from './jira-user-matcher.service';
import { JiraController } from './jira.controller';

/**
 * Jira Module
 *
 * Handles Jira API operations and task syncing.
 *
 * Note: OAuth is handled by the gateway's JiraModule.
 * This module handles:
 * - Jira API operations (projects, issues, comments)
 * - User matching
 * - Internal API for agent tools
 */
@Module({
  controllers: [JiraController, JiraInternalController],
  providers: [JiraApiService, JiraUserMatcherService, JiraSyncService],
  exports: [JiraApiService, JiraUserMatcherService, JiraSyncService],
})
export class JiraModule {}
