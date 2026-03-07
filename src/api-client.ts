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
  overallScore: number | null;
  complexityScore: number | null;
  securityScore: number | null;
  blastRadiusScore: number | null;
  testCoverageScore: number | null;
  breakingChangeScore: number | null;
  dependencyRiskScore: number | null;
  summary: string | null;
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
   * Read the error message from an API error response.
   * Returns a human-readable message string.
   */
  private async readErrorMessage(
    response: Response
  ): Promise<string> {
    try {
      const body = await response.json();
      return (body as any)?.error?.message || response.statusText;
    } catch {
      return response.statusText;
    }
  }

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
      const message = await this.readErrorMessage(response);

      if (response.status === 402) {
        throw new Error(
          `${message}. Upgrade your plan at https://mergeshield.dev/dashboard/settings`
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
      const message = await this.readErrorMessage(response);
      throw new Error(
        `Get analysis failed (${response.status}): ${message}`
      );
    }

    const json = (await response.json()) as { data: AnalysisResult };
    return json.data;
  }
}
