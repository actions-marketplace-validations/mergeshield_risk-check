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
    const failOnError =
      core.getInput("fail-on-error").toLowerCase() !== "false";
    const token =
      core.getInput("github-token") || process.env.GITHUB_TOKEN || "";

    // Mask secrets to prevent leaking in logs
    core.setSecret(apiKey);
    if (token) core.setSecret(token);

    // Validate parsed inputs
    if (isNaN(riskThreshold) || riskThreshold < 0 || riskThreshold > 100) {
      throw new Error(
        "risk-threshold must be a number between 0 and 100"
      );
    }
    if (isNaN(timeout) || timeout <= 0) {
      throw new Error("timeout must be a positive number of seconds");
    }

    const context = github.context;

    // Validate this is a PR event
    if (!context.payload.pull_request) {
      core.info("Not a pull request event. Skipping analysis.");
      return;
    }

    // Validate repository payload
    const repoFullName = context.payload.repository?.full_name;
    const repoId = context.payload.repository?.id;
    if (!repoFullName || !repoId) {
      core.setFailed(
        "Unable to determine repository. Is this running on a pull_request event?"
      );
      return;
    }

    const pr = context.payload.pull_request;
    const client = new MergeShieldClient(apiUrl, apiKey);

    // Step 1: Trigger analysis
    core.info(`🔍 Triggering risk analysis for PR #${pr.number}...`);
    const trigger = await client.triggerAnalysis({
      repositoryFullName: repoFullName,
      repositoryId: repoId,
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
    let consecutiveErrors = 0;

    while (Date.now() - startTime < timeout * 1000) {
      await sleep(pollInterval);

      try {
        analysis = await client.getAnalysis(trigger.analysisId);
        consecutiveErrors = 0; // Reset on success
      } catch (pollErr) {
        consecutiveErrors++;
        const errMsg =
          pollErr instanceof Error ? pollErr.message : String(pollErr);

        if (consecutiveErrors >= 3) {
          core.warning(`Poll failed (attempt ${consecutiveErrors}): ${errMsg}`);
        } else {
          core.debug(`Poll failed (attempt ${consecutiveErrors}): ${errMsg}`);
        }

        // After 10 consecutive failures, give up
        if (consecutiveErrors >= 10) {
          const msg = `Polling failed after ${consecutiveErrors} consecutive errors. Last error: ${errMsg}`;
          if (failOnError) {
            core.setFailed(msg);
          } else {
            core.warning(msg);
          }
          core.setOutput("status", "failed");
          return;
        }
        continue;
      }

      if (analysis.status === "completed") {
        const score = analysis.overallScore ?? 0;
        core.info(
          `✅ Analysis completed: ${score}/100 (${getRiskLevel(score)})`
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
    const riskScore = analysis.overallScore ?? 0;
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
    core.setOutput("summary", analysis.summary || "");
    core.setOutput("status", "completed");

    // Step 4: Write job summary
    const summaryLines = [
      [
        { header: true, data: "Metric" },
        { header: true, data: "Value" },
      ],
      ["Risk Score", `${riskScore}/100`],
      ["Risk Level", riskLevel.toUpperCase()],
      ["Threshold", `${riskThreshold}`],
      ["Result", riskScore >= riskThreshold ? "❌ FAILED" : "✅ PASSED"],
    ];

    // Include AI summary if available
    if (analysis.summary) {
      summaryLines.push(["Summary", analysis.summary]);
    }

    await core.summary
      .addHeading("MergeShield Risk Analysis", 2)
      .addTable(summaryLines)
      .addLink("View Full Analysis →", analysisUrl)
      .write();

    // Step 5: Set commit status on GitHub
    if (token) {
      try {
        const octokit = github.getOctokit(token);
        const [statusOwner, statusRepo] = repoFullName.split("/");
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
