import React from "react";

function trackerClass(status) {
  if (status === "completed") return "trackerStep trackerStepComplete";
  if (status === "in_progress") return "trackerStep trackerStepActive";
  if (status === "failed") return "trackerStep trackerStepFailed";
  return "trackerStep";
}

function statusToneClass(state) {
  if (state === "live") return "runtimeBadge runtimeBadgeLive";
  if (state === "stopped") return "runtimeBadge runtimeBadgeStopped";
  if (state === "failed" || state === "terminated") return "runtimeBadge runtimeBadgeFailed";
  if (state === "starting" || state === "building" || state === "deploying" || state === "queued") {
    return "runtimeBadge runtimeBadgeWorking";
  }
  return "runtimeBadge";
}

export default function DeploymentProgressTracker({ progress }) {
  if (!progress) {
    return (
      <div className="progressShell">
        <div className="progressHeader">
          <div>
            <div className="progressEyebrow">Deployment Progress</div>
            <div className="progressTitle">Preparing tracker…</div>
          </div>
        </div>
        <div className="progressBarTrack">
          <div className="progressBarFill" style={{ width: "8%" }} />
        </div>
      </div>
    );
  }

  return (
    <div className="progressShell">
      <div className="progressHeader">
        <div>
          <div className="progressEyebrow">Deployment Progress</div>
          <div className="progressTitle">{progress.progressLabel}</div>
          <div className="progressCurrentStep">Current stage: {progress.currentStepLabel}</div>
        </div>
        <div className="progressHeaderAside">
          <span className={statusToneClass(progress.runtimeStatus?.state)}>
            {progress.runtimeStatus?.label || "Unknown"}
          </span>
          {progress.runtimeStatus?.liveUrl && (
            <a
              className="btn btn-primary progressOpenSite"
              href={progress.runtimeStatus.liveUrl}
              target="_blank"
              rel="noreferrer"
            >
              Open Site
            </a>
          )}
        </div>
      </div>

      <div className="progressBarRow">
        <div className="progressBarTrack">
          <div className="progressBarFill" style={{ width: `${progress.overallPercentage}%` }} />
        </div>
        <div className="progressPercent">{progress.overallPercentage}%</div>
      </div>

      <div className="trackerSteps" role="list" aria-label="Deployment milestones">
        {progress.stageStatuses.map((stage, index) => (
          <div key={stage.key} className={trackerClass(stage.status)} role="listitem">
            <div className="trackerStepLine" aria-hidden="true" />
            <div className="trackerStepCircle">
              {stage.status === "completed" ? "✓" : index + 1}
            </div>
            <div className="trackerStepBody">
              <div className="trackerStepTitle">{stage.title}</div>
              <div className="trackerStepMeta">{stage.statusLabel}</div>
            </div>
          </div>
        ))}
      </div>

      <div className="runtimeSummary">
        <div className="runtimeSummaryText">
          {progress.runtimeStatus?.message || "Deployment status available."}
        </div>
        {progress.errorMessage && (
          <div className="runtimeSummaryError">{progress.errorMessage}</div>
        )}
      </div>
    </div>
  );
}
