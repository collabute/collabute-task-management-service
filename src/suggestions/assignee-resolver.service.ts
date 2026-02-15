import { Injectable } from '@nestjs/common';
import type {
  MeetingParticipantContext,
  LinearTeamMember,
} from './suggestion.types';

export interface ResolvedAssignee {
  linearUserId: string;
  displayName: string;
  email?: string;
  platformUserId?: string;
  confidence: number; // 0-1
  matchReason: 'exact_name' | 'partial_name' | 'email' | 'fuzzy';
}

interface AssigneeResolverContext {
  participants?: MeetingParticipantContext[];
  linearTeamMembers?: LinearTeamMember[];
}

@Injectable()
export class AssigneeResolverService {
  /**
   * Resolve a name from transcript to a Linear team member
   *
   * Matching priority:
   * 1. Exact name match with Linear team member
   * 2. First name match with meeting participant, then match to Linear
   * 3. Fuzzy matching (Levenshtein distance)
   */
  resolveAssignee(
    name: string,
    context: AssigneeResolverContext,
  ): ResolvedAssignee | null {
    const { participants = [], linearTeamMembers = [] } = context;
    const normalizedName = this.normalizeName(name);

    if (!normalizedName || linearTeamMembers.length === 0) {
      return null;
    }

    // 1. Try exact match with Linear team members
    const exactMatch = linearTeamMembers.find(
      (member) =>
        this.normalizeName(member.displayName) === normalizedName ||
        this.normalizeName(member.email?.split('@')[0] ?? '') ===
          normalizedName,
    );

    if (exactMatch) {
      return {
        linearUserId: exactMatch.linearUserId,
        displayName: exactMatch.displayName,
        email: exactMatch.email,
        platformUserId: exactMatch.platformUserId,
        confidence: 1.0,
        matchReason: 'exact_name',
      };
    }

    // 2. Try first name match
    const firstName = normalizedName.split(' ')[0];
    const firstNameMatches = linearTeamMembers.filter((member) => {
      const memberFirstName = this.normalizeName(member.displayName).split(
        ' ',
      )[0];
      return memberFirstName === firstName;
    });

    if (firstNameMatches.length === 1) {
      // Unique first name match
      return {
        linearUserId: firstNameMatches[0].linearUserId,
        displayName: firstNameMatches[0].displayName,
        email: firstNameMatches[0].email,
        platformUserId: firstNameMatches[0].platformUserId,
        confidence: 0.9,
        matchReason: 'partial_name',
      };
    }

    // 3. Try to match via meeting participants (if name matches a participant)
    const matchingParticipant = participants.find(
      (p) =>
        this.normalizeName(p.displayName) === normalizedName ||
        this.normalizeName(p.displayName).split(' ')[0] === firstName,
    );

    if (matchingParticipant?.email) {
      // Try to find Linear member by email
      const emailMatch = linearTeamMembers.find(
        (member) =>
          member.email?.toLowerCase() ===
          matchingParticipant.email?.toLowerCase(),
      );

      if (emailMatch) {
        return {
          linearUserId: emailMatch.linearUserId,
          displayName: emailMatch.displayName,
          email: emailMatch.email,
          platformUserId: emailMatch.platformUserId,
          confidence: 0.95,
          matchReason: 'email',
        };
      }
    }

    // 4. Fuzzy matching
    const fuzzyMatch = this.findFuzzyMatch(normalizedName, linearTeamMembers);
    if (fuzzyMatch) {
      return fuzzyMatch;
    }

    return null;
  }

  /**
   * Resolve multiple assignee mentions from transcript
   */
  resolveAssignees(
    names: string[],
    context: AssigneeResolverContext,
  ): Map<string, ResolvedAssignee | null> {
    const results = new Map<string, ResolvedAssignee | null>();

    for (const name of names) {
      results.set(name, this.resolveAssignee(name, context));
    }

    return results;
  }

  /**
   * Extract potential assignee names from text
   * Looks for patterns like "John, can you...", "@Sarah", "assign to Mike"
   */
  extractAssigneeNames(text: string): string[] {
    const patterns = [
      // "John, can you..." or "John will..."
      /\b([A-Z][a-z]+)(?:,\s*(?:can|could|will|should|would)\s+you)/g,
      // "@John" or "@ John"
      /@\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/g,
      // "assign to John" or "assigned to John"
      /assign(?:ed)?\s+(?:to\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/gi,
      // "John is responsible" or "John owns"
      /\b([A-Z][a-z]+)\s+(?:is\s+)?(?:responsible|owns|will\s+handle|will\s+take)/g,
      // "let's have John..."
      /let'?s\s+(?:have\s+)?([A-Z][a-z]+)/gi,
    ];

    const names: string[] = [];

    for (const pattern of patterns) {
      const matches = text.matchAll(pattern);
      for (const match of matches) {
        if (match[1]) {
          names.push(match[1].trim());
        }
      }
    }

    // Deduplicate
    return [...new Set(names)];
  }

  private normalizeName(name: string): string {
    return name
      .toLowerCase()
      .trim()
      .replace(/[^a-z\s]/g, '')
      .replace(/\s+/g, ' ');
  }

  private findFuzzyMatch(
    targetName: string,
    members: LinearTeamMember[],
  ): ResolvedAssignee | null {
    let bestMatch: { member: LinearTeamMember; distance: number } | null = null;
    const targetLength = targetName.length;

    for (const member of members) {
      const memberName = this.normalizeName(member.displayName);
      const distance = this.levenshteinDistance(targetName, memberName);
      const maxLength = Math.max(targetLength, memberName.length);
      const similarity = 1 - distance / maxLength;

      // Require at least 70% similarity
      if (similarity >= 0.7) {
        if (!bestMatch || distance < bestMatch.distance) {
          bestMatch = { member, distance };
        }
      }
    }

    if (bestMatch) {
      const maxLength = Math.max(
        targetName.length,
        this.normalizeName(bestMatch.member.displayName).length,
      );
      const confidence = 1 - bestMatch.distance / maxLength;

      return {
        linearUserId: bestMatch.member.linearUserId,
        displayName: bestMatch.member.displayName,
        email: bestMatch.member.email,
        platformUserId: bestMatch.member.platformUserId,
        confidence: Math.min(confidence, 0.8), // Cap fuzzy matches at 0.8
        matchReason: 'fuzzy',
      };
    }

    return null;
  }

  private levenshteinDistance(a: string, b: string): number {
    const matrix: number[][] = [];

    for (let i = 0; i <= b.length; i++) {
      matrix[i] = [i];
    }
    for (let j = 0; j <= a.length; j++) {
      matrix[0][j] = j;
    }

    for (let i = 1; i <= b.length; i++) {
      for (let j = 1; j <= a.length; j++) {
        if (b.charAt(i - 1) === a.charAt(j - 1)) {
          matrix[i][j] = matrix[i - 1][j - 1];
        } else {
          matrix[i][j] = Math.min(
            matrix[i - 1][j - 1] + 1, // substitution
            matrix[i][j - 1] + 1, // insertion
            matrix[i - 1][j] + 1, // deletion
          );
        }
      }
    }

    return matrix[b.length][a.length];
  }
}
