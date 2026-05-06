import { Injectable } from '@nestjs/common';

export interface RecommendationEvidenceReference {
  type: 'meeting' | 'feedback' | 'insight' | 'recommendation' | 'task';
  id: string;
  label: string;
  excerpt?: string;
}

export interface RecommendationEvidenceItem {
  id: string;
  title: string;
  description?: string;
  score: number;
  sourceReferences: RecommendationEvidenceReference[];
  createdAt: string;
}

@Injectable()
export class RecommendationTaskService {
  async generateRecommendationEvidence(_input: {
    organizationId: string;
    query: string;
    topK: number;
  }): Promise<RecommendationEvidenceItem[]> {
    return [];
  }

  synthesizeRecommendationAnswer(input: {
    query: string;
    evidence: RecommendationEvidenceItem[];
  }): { answer: string; sourcesUsed: RecommendationEvidenceReference[] } {
    if (input.evidence.length === 0) {
      return {
        answer:
          'I could not find strong recommendation evidence for that query yet. Can you clarify the product area or timeframe?',
        sourcesUsed: [],
      };
    }

    const top = input.evidence.slice(0, 3);
    const bullets = top
      .map((item, index) => `${index + 1}. ${item.title} (score ${item.score.toFixed(2)})`)
      .join('\n');

    return {
      answer: `Top recommendation evidence for "${input.query}":\n${bullets}`,
      sourcesUsed: top.flatMap((item) => item.sourceReferences),
    };
  }
}
