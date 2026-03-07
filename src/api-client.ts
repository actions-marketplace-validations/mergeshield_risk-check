interface TriggerInput {
  repositoryFullName: string;
  repositoryId: number;
  prNumber: number;
  prTitle: string;
  prAuthor: string;
  headSha: string;
  baseBranch: string;
  headBranch: string;
  githubToken: string;
  riskThreshold?: number;
}

interface TriggerResult {
  analysisId: string;
  pullRequestId: string;
  repoId: string;
  status: string;
}

interface AnalysisResult {
  id: string;
  status: string;
  overallScore: number;
  complexityScore: number;
  securityScore: number;
  blastRadiusScore: number;
  testCoverageScore: number;
  breakingChangeScore: number;
  summary: string;
}

/**
 * Client for the MergeShield API.
 * Used by the GitHub Action to trigger analyses and poll for results.
 */
export class MergeShieldClient {
  constructor(
    private baseUrl: string,
    private apiKey: string
  ) {}

  /**
   * Trigger a PR risk analysis.
   * Returns an analysis ID that can be polled for completion.
   */
  async triggerAnalysis(input: TriggerInput): Promise<TriggerResult> {
    const response = await fetch(`${this.baseUrl}/api/analyses/trigger`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const message =
        (error as any)?.error?.message || response.statusText;

      if (response.status === 402) {
        throw new Error(
          `Analysis quota exceeded. Upgrade your plan at https://mergeshield.dev/dashboard/settings`
        );
      }

      throw new Error(`Trigger failed (${response.status}): ${message}`);
    }

    const json = (await response.json()) as { data: TriggerResult };
    return json.data;
  }

  /**
   * Get the current status and results of an analysis.
   * Poll this endpoint until status is "completed" or "failed".
   */
  async getAnalysis(id: string): Promise<AnalysisResult> {
    const response = await fetch(`${this.baseUrl}/api/analyses/${id}`, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
    });

    if (!response.ok) {
      throw new Error(`Get analysis failed (${response.status})`);
    }

    const json = (await response.json()) as { data: AnalysisResult };
    return json.data;
  }
}
