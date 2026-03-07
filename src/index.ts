import * as core from "@actions/core";
import * as github from "@actions/github";
import { MergeShieldClient } from "./api-client";

async function run(): Promise<void> {
  try {
    // Read inputs
    const apiKey = core.getInput("api-key", { required: true });
    const apiUrl =
      core.getInput("api-url") || "https://api.mergeshield.dev";
    const riskThreshold = parseInt(
      core.getInput("risk-threshold") || "50",
      10
    );
    const timeout = parseInt(core.getInput("timeout") || "300", 10);
    const failOnError = core.getInput("fail-on-error") !== "false";
    const token =
      core.getInput("github-token") || process.env.GITHUB_TOKEN || "";

    const context = github.context;

    // Validate this is a PR event
    if (!context.payload.pull_request) {
      core.info("Not a pull request event. Skipping analysis.");
      return;
    }

    const pr = context.payload.pull_request;
    const client = new MergeShieldClient(apiUrl, apiKey);

    // Step 1: Trigger analysis
    core.info(`🔍 Triggering risk analysis for PR #${pr.number}...`);
    const trigger = await client.triggerAnalysis({
      repositoryFullName: context.payload.repository?.full_name || "",
      repositoryId: context.payload.repository?.id || 0,
      prNumber: pr.number,
      prTitle: pr.title || `PR #${pr.number}`,
      prAuthor: pr.user?.login || "",
      headSha: pr.head?.sha || context.sha,
      baseBranch: pr.base?.ref || "main",
      headBranch: pr.head?.ref || "",
      githubToken: token,
      riskThreshold,
    });

    core.info(`📋 Analysis queued (ID: ${trigger.analysisId})`);

    // Step 2: Poll for completion
    const startTime = Date.now();
    const pollInterval = 5000; // 5 seconds
    let analysis: Awaited<ReturnType<typeof client.getAnalysis>> | null =
      null;

    while (Date.now() - startTime < timeout * 1000) {
      await sleep(pollInterval);

      try {
        analysis = await client.getAnalysis(trigger.analysisId);
      } catch {
        // Transient fetch error, keep polling
        core.debug("Poll failed, retrying...");
        continue;
      }

      if (analysis.status === "completed") {
        core.info(
          `✅ Analysis completed: ${analysis.overallScore}/100 (${getRiskLevel(analysis.overallScore)})`
        );
        break;
      }

      if (analysis.status === "failed") {
        if (failOnError) {
          core.setFailed("Analysis failed");
        } else {
          core.warning("Analysis failed");
        }
        core.setOutput("status", "failed");
        return;
      }

      const elapsed = Math.round((Date.now() - startTime) / 1000);
      core.info(`⏳ Analysis in progress... (${elapsed}s)`);
    }

    // Check for timeout
    if (!analysis || analysis.status !== "completed") {
      const msg = `Analysis timed out after ${timeout}s`;
      if (failOnError) {
        core.setFailed(msg);
      } else {
        core.warning(msg);
      }
      core.setOutput("status", "timeout");
      return;
    }

    // Step 3: Set outputs
    const riskScore = analysis.overallScore;
    const riskLevel = getRiskLevel(riskScore);
    // Derive dashboard URL from API URL
    const dashboardUrl = apiUrl
      .replace(/^(https?:\/\/)api\./, "$1")
      .replace(/\/$/, "");
    const analysisUrl = `${dashboardUrl}/dashboard/pulls/${trigger.pullRequestId}`;

    core.setOutput("risk-score", riskScore.toString());
    core.setOutput("risk-level", riskLevel);
    core.setOutput("analysis-id", trigger.analysisId);
    core.setOutput("analysis-url", analysisUrl);
    core.setOutput("status", "completed");

    // Step 4: Write job summary
    await core.summary
      .addHeading("MergeShield Risk Analysis", 2)
      .addTable([
        [
          { header: true, data: "Metric" },
          { header: true, data: "Value" },
        ],
        ["Risk Score", `${riskScore}/100`],
        ["Risk Level", riskLevel.toUpperCase()],
        ["Threshold", `${riskThreshold}`],
        ["Result", riskScore >= riskThreshold ? "❌ FAILED" : "✅ PASSED"],
      ])
      .addLink("View Full Analysis →", analysisUrl)
      .write();

    // Step 5: Set commit status on GitHub
    if (token) {
      try {
        const octokit = github.getOctokit(token);
        const [statusOwner, statusRepo] = (
          context.payload.repository?.full_name || ""
        ).split("/");
        const sha = pr.head?.sha || context.sha;
        const passed = riskScore < riskThreshold;
        await octokit.rest.repos.createCommitStatus({
          owner: statusOwner,
          repo: statusRepo,
          sha,
          state: passed ? "success" : "failure",
          context: "mergeshield/risk-check",
          description: passed
            ? `Risk: ${riskScore}/100 (${riskLevel})`
            : `Risk: ${riskScore}/100 exceeds threshold ${riskThreshold}`,
          target_url: analysisUrl,
        });
        core.info(
          `📌 Commit status set: ${passed ? "success" : "failure"}`
        );
      } catch (statusErr) {
        core.warning(
          `Failed to set commit status: ${statusErr instanceof Error ? statusErr.message : String(statusErr)}`
        );
      }
    }

    // Step 6: Pass/fail based on threshold
    if (riskScore >= riskThreshold) {
      core.setFailed(
        `Risk score ${riskScore}/100 (${riskLevel}) exceeds threshold of ${riskThreshold}`
      );
    } else {
      core.info(
        `✅ Risk check passed: ${riskScore}/100 (${riskLevel}) < threshold ${riskThreshold}`
      );
    }
  } catch (error) {
    core.setFailed(
      `Action failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function getRiskLevel(score: number): string {
  if (score < 25) return "low";
  if (score < 50) return "medium";
  if (score < 75) return "high";
  return "critical";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

run();
