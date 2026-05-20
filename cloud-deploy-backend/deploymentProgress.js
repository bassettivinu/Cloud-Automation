const STAGE_DEFINITIONS = [
  { key: "upload", title: "Upload" },
  { key: "s3", title: "S3" },
  { key: "instanceSecurity", title: "Instance & Security" },
  { key: "deployment", title: "Deployment" },
  { key: "live", title: "Live" },
];

const FAILURE_PATTERN = /\b(failed|error|timed out|timeout|terminated|cancelled|cancelling|stderr=|incorrectinstancestate)\b/i;

const EVENT_DEFINITIONS = [
  { stageKey: "upload", progress: 5, match: ({ message }) => /^ZIP uploaded:/i.test(message) },
  { stageKey: "upload", progress: 15, match: ({ message }) => /Deployment created and marked as queued/i.test(message) },
  { stageKey: "s3", progress: 30, match: ({ message }) => /uploaded to S3/i.test(message) },
  { stageKey: "instanceSecurity", progress: 35, match: ({ message }) => /New EC2 instance launched/i.test(message) },
  { stageKey: "instanceSecurity", progress: 42, match: ({ message }) => /Waiting for public IP/i.test(message) },
  { stageKey: "instanceSecurity", progress: 50, match: ({ message }) => /Public IP assigned/i.test(message) },
  { stageKey: "instanceSecurity", progress: 58, match: ({ message }) => /Waiting for SSM Online/i.test(message) },
  { stageKey: "instanceSecurity", progress: 65, match: ({ message }) => /SSM agent is online/i.test(message) },
  { stageKey: "deployment", progress: 70, match: ({ message }) => /Run Command (started|resumed)/i.test(message) },
  { stageKey: "deployment", progress: 76, match: ({ message }) => /Run Command status:\s*Pending/i.test(message) },
  { stageKey: "deployment", progress: 84, match: ({ message }) => /Run Command status:\s*InProgress/i.test(message) },
  { stageKey: "deployment", progress: 90, match: ({ message }) => /Run Command completed successfully/i.test(message) },
  { stageKey: "live", progress: 100, match: ({ message }) => /Deployment is live at|App is live at|Instance started successfully\. App is live at/i.test(message) },
];

const STATUS_LABELS = {
  pending: "Pending",
  in_progress: "In Progress",
  completed: "Completed",
  failed: "Failed",
};

function normalizeMessage(message) {
  return String(message || "").trim();
}

function cloneStages() {
  return STAGE_DEFINITIONS.map((stage) => ({
    ...stage,
    status: "pending",
  }));
}

function markStagesCompleted(stages, lastCompletedIndex) {
  for (let index = 0; index <= lastCompletedIndex; index += 1) {
    if (stages[index]) stages[index].status = "completed";
  }
}

function findStageIndex(stageKey) {
  return STAGE_DEFINITIONS.findIndex((stage) => stage.key === stageKey);
}

function inferStageKeyFromLog(log) {
  const message = normalizeMessage(log?.message);
  const stage = String(log?.stage || "").toLowerCase();

  if (EVENT_DEFINITIONS.some((event) => event.stageKey === "upload" && event.match({ message, stage }))) {
    return "upload";
  }
  if (EVENT_DEFINITIONS.some((event) => event.stageKey === "s3" && event.match({ message, stage }))) {
    return "s3";
  }
  if (EVENT_DEFINITIONS.some((event) => event.stageKey === "instanceSecurity" && event.match({ message, stage }))) {
    return "instanceSecurity";
  }
  if (EVENT_DEFINITIONS.some((event) => event.stageKey === "deployment" && event.match({ message, stage }))) {
    return "deployment";
  }
  if (EVENT_DEFINITIONS.some((event) => event.stageKey === "live" && event.match({ message, stage }))) {
    return "live";
  }

  if (stage === "queue" || stage === "upload" || stage === "github") return "upload";
  if (stage === "s3") return "s3";
  if (stage === "ec2" || stage === "ssm") return "instanceSecurity";
  if (stage === "live") return "live";
  if (stage === "error" || stage === "terminated" || stage === "stopped") return "deployment";

  return null;
}

function extractLiveUrl(message, deployment) {
  const text = normalizeMessage(message);
  const explicitUrl = text.match(/https?:\/\/[^\s]+/i)?.[0];
  if (explicitUrl) return explicitUrl;
  if (deployment?.app_url) return deployment.app_url;
  if (deployment?.public_ip) return `http://${deployment.public_ip}`;
  return null;
}

function getRuntimeStatus(deployment, liveReached, liveUrl, errorMessage) {
  const status = String(deployment?.status || "").toLowerCase();
  const runtimeUrl = deployment?.app_url || liveUrl || (deployment?.public_ip ? `http://${deployment.public_ip}` : null);

  if (status === "stopped") {
    return {
      state: "stopped",
      label: "Stopped",
      message: "The instance is stopped. Deployment progress is preserved from the last successful release.",
      liveUrl: null,
    };
  }

  if (status === "starting") {
    return {
      state: "starting",
      label: "Starting",
      message: "Start requested. Waiting for the instance to come back online and refresh its public IP.",
      liveUrl: runtimeUrl,
    };
  }

  if (status === "terminated") {
    return {
      state: "terminated",
      label: "Terminated",
      message: "The instance has been terminated.",
      liveUrl: null,
    };
  }

  if (status === "failed") {
    return {
      state: "failed",
      label: "Failed",
      message: errorMessage || deployment?.error_message || "Deployment failed.",
      liveUrl: runtimeUrl,
    };
  }

  if (status === "live") {
    return {
      state: "live",
      label: "Live",
      message: runtimeUrl ? "Deployment is live and serving traffic." : "Deployment is live.",
      liveUrl: runtimeUrl,
    };
  }

  if (liveReached && runtimeUrl) {
    return {
      state: "live",
      label: "Live",
      message: "The last successful deployment is available.",
      liveUrl: runtimeUrl,
    };
  }

  if (status === "queued" || status === "building" || status === "deploying") {
    return {
      state: status,
      label: status === "queued" ? "Queued" : status === "building" ? "Building" : "Deploying",
      message: "Deployment automation is running.",
      liveUrl: runtimeUrl,
    };
  }

  return {
    state: status || "unknown",
    label: status ? status.charAt(0).toUpperCase() + status.slice(1) : "Unknown",
    message: runtimeUrl ? "Deployment details are available." : "Deployment details are available.",
    liveUrl: runtimeUrl,
  };
}

function deriveDeploymentProgress({ deployment, logs }) {
  const stages = cloneStages();
  const orderedLogs = Array.isArray(logs) ? logs : [];
  let overallPercentage = 1;
  let currentStageKey = "upload";
  let currentStepLabel = "Upload";
  let liveUrl = deployment?.app_url || (deployment?.public_ip ? `http://${deployment.public_ip}` : null);
  let errorMessage = deployment?.error_message || null;
  let failedStageKey = null;
  let lastCompletedIndex = -1;
  let liveReached = false;

  for (const rawLog of orderedLogs) {
    const message = normalizeMessage(rawLog?.message);
    const stage = String(rawLog?.stage || "").toLowerCase();
    const level = String(rawLog?.level || "").toLowerCase();
    const context = { message, stage, level };

    if (!liveUrl) {
      liveUrl = extractLiveUrl(message, deployment);
    }

    const matchedEvent = EVENT_DEFINITIONS.find((event) => event.match(context));
    if (matchedEvent) {
      const stageIndex = findStageIndex(matchedEvent.stageKey);
      if (stageIndex !== -1) {
        currentStageKey = matchedEvent.stageKey;
        currentStepLabel = STAGE_DEFINITIONS[stageIndex].title;
        overallPercentage = Math.max(overallPercentage, matchedEvent.progress);
        markStagesCompleted(stages, stageIndex - (matchedEvent.stageKey === "live" ? 0 : 1));
        if (matchedEvent.stageKey === "live") {
          stages[stageIndex].status = "completed";
          lastCompletedIndex = Math.max(lastCompletedIndex, stageIndex);
          liveReached = true;
        } else {
          stages[stageIndex].status = "in_progress";
          lastCompletedIndex = Math.max(lastCompletedIndex, stageIndex - 1);
        }
      }
    }

    const failed = level === "error" || FAILURE_PATTERN.test(message);
    if (failed) {
      failedStageKey = inferStageKeyFromLog(rawLog) || currentStageKey;
      errorMessage = message || errorMessage || "Deployment failed.";
      break;
    }
  }

  if (deployment?.status === "live") {
    overallPercentage = 100;
    currentStageKey = "live";
    currentStepLabel = "Live";
    markStagesCompleted(stages, stages.length - 1);
    liveReached = true;
  } else if ((deployment?.status === "stopped" || deployment?.status === "starting") && liveReached) {
    overallPercentage = 100;
    currentStageKey = "live";
    currentStepLabel = "Live";
    markStagesCompleted(stages, stages.length - 1);
  } else if (deployment?.status === "deploying" && overallPercentage < 70) {
    overallPercentage = 70;
    currentStageKey = "deployment";
    currentStepLabel = "Deployment";
    markStagesCompleted(stages, 2);
    stages[3].status = "in_progress";
  } else if (deployment?.status === "building" && overallPercentage < 35) {
    overallPercentage = 35;
    currentStageKey = "instanceSecurity";
    currentStepLabel = "Instance & Security";
    markStagesCompleted(stages, 1);
    stages[2].status = "in_progress";
  } else if (deployment?.status === "queued" && overallPercentage < 15) {
    overallPercentage = 15;
    currentStageKey = "upload";
    currentStepLabel = "Upload";
    stages[0].status = "in_progress";
  }

  if (failedStageKey) {
    const failedIndex = findStageIndex(failedStageKey);
    if (failedIndex !== -1) {
      markStagesCompleted(stages, failedIndex - 1);
      stages[failedIndex].status = "failed";
      for (let index = failedIndex + 1; index < stages.length; index += 1) {
        stages[index].status = "pending";
      }
      currentStageKey = failedStageKey;
      currentStepLabel = STAGE_DEFINITIONS[failedIndex].title;
    }
  } else {
    let inProgressIndex = stages.findIndex((stage) => stage.status === "in_progress");
    if (inProgressIndex === -1 && !liveReached) {
      const nextIndex = Math.min(lastCompletedIndex + 1, stages.length - 1);
      if (stages[nextIndex] && stages[nextIndex].status === "pending") {
        stages[nextIndex].status = "in_progress";
        inProgressIndex = nextIndex;
      }
    }
    if (inProgressIndex !== -1) {
      currentStageKey = stages[inProgressIndex].key;
      currentStepLabel = stages[inProgressIndex].title;
    }
  }

  if (!errorMessage && deployment?.status === "failed") {
    errorMessage = deployment.error_message || "Deployment failed.";
  }

  const runtimeStatus = getRuntimeStatus(deployment, liveReached, liveUrl, errorMessage);

  return {
    overallPercentage: Math.max(1, Math.min(100, overallPercentage)),
    currentStage: currentStageKey,
    currentStepLabel,
    progressLabel:
      runtimeStatus.state === "live" && overallPercentage === 100
        ? "100% Live"
        : `${Math.max(1, Math.min(100, overallPercentage))}% Complete`,
    stageStatuses: stages.map((stage) => ({
      key: stage.key,
      title: stage.title,
      status: stage.status,
      statusLabel: STATUS_LABELS[stage.status] || STATUS_LABELS.pending,
    })),
    runtimeStatus,
    liveUrl: runtimeStatus.liveUrl || liveUrl,
    errorMessage,
    logSectionTitle: "View Detailed Logs",
  };
}

module.exports = {
  STAGE_DEFINITIONS,
  deriveDeploymentProgress,
};
