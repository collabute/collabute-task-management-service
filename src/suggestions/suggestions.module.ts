import { Module } from '@nestjs/common';
import { SuggestionsController } from './suggestions.controller';
import { SuggestionsService } from './suggestions.service';
import { SuggestionGeneratorService } from './suggestion-generator.service';
import { SuggestionExecutorService } from './suggestion-executor.service';
import { SuggestionModifierService } from './suggestion-modifier.service';
import { NotificationGeneratorService } from './notification-generator.service';
import { AssigneeResolverService } from './assignee-resolver.service';
import { PreferenceLearnerService } from './preference-learner.service';
import { TriageService } from './triage.service';
import { LinearTeamRosterLoader } from './linear-team-roster.loader';
import { SuggestionAssigneeResolutionService } from './suggestion-assignee-resolution.service';
import { SuggestionModificationPlanApplier } from './suggestion-modification-plan-applier';
import { SuggestionModificationPlanGeneratorService } from './suggestion-modification-plan-generator.service';
import { AiModule } from '../ai';
import { ProvidersModule } from '../providers';
import { LinearModule } from '../linear/linear.module';
import { ExternalTasksModule } from '../external-tasks/external-tasks.module';
import { GatewayMemoryClient, InboxClient } from '../common';

@Module({
  imports: [AiModule, ProvidersModule, LinearModule, ExternalTasksModule],
  controllers: [SuggestionsController],
  providers: [
    SuggestionsService,
    SuggestionGeneratorService,
    SuggestionExecutorService,
    SuggestionModifierService,
    NotificationGeneratorService,
    AssigneeResolverService,
    PreferenceLearnerService,
    TriageService,
    LinearTeamRosterLoader,
    SuggestionAssigneeResolutionService,
    SuggestionModificationPlanApplier,
    SuggestionModificationPlanGeneratorService,
    GatewayMemoryClient,
    InboxClient,
  ],
  exports: [
    SuggestionsService,
    SuggestionGeneratorService,
    SuggestionExecutorService,
    SuggestionModifierService,
    NotificationGeneratorService,
    AssigneeResolverService,
    LinearTeamRosterLoader,
    PreferenceLearnerService,
    TriageService,
  ],
})
export class SuggestionsModule {}
