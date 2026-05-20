import React, { useEffect, useMemo, useState } from "react";
import axios from "axios";
import DeploymentProgressTracker from "./components/DeploymentProgressTracker";

const api = axios.create({ baseURL: "/api", withCredentials: true });

function cx(...a) {
  return a.filter(Boolean).join(" ");
}

function Input({ label, ...props }) {
  return (
    <label className="field">
      <span className="label">{label}</span>
      <input className="input" {...props} />
    </label>
  );
}

function Button({ variant = "primary", className, ...props }) {
  return <button className={cx("btn", `btn-${variant}`, className)} {...props} />;
}

function Card({ title, subtitle, children, right, className }) {
  return (
    <div className={cx("card", className)}>
      <div className="cardHead">
        <div>
          <div className="cardTitle">{title}</div>
          {subtitle && <div className="cardSub">{subtitle}</div>}
        </div>
        {right}
      </div>
      <div className="cardBody">{children}</div>
    </div>
  );
}

function formatDate(value) {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString();
}

function formatBytes(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num) || num <= 0) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = num;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size.toFixed(size >= 10 || unitIndex == 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  if (!Number.isFinite(seconds)) return "-";

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  return [hours, minutes, secs].map((value) => String(value).padStart(2, "0")).join(":");
}

function toTimestamp(value) {
  if (!value) return 0;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function stampUptimeSnapshot(item) {
  if (!item || typeof item !== "object") return item;
  return {
    ...item,
    uptimeSnapshotAt: Date.now(),
  };
}

function getLiveUptimeSeconds(item, nowMs) {
  const baseSeconds = Number(item?.instance_uptime_seconds || 0);
  if (!Number.isFinite(baseSeconds) || baseSeconds < 0) return null;
  if (item?.status !== "live") return baseSeconds;

  const snapshotAt = Number(item?.uptimeSnapshotAt || 0);
  if (!snapshotAt) return baseSeconds;

  const elapsedSeconds = Math.max(0, Math.floor((nowMs - snapshotAt) / 1000));
  return baseSeconds + elapsedSeconds;
}

const ACTIVE_DEPLOYMENT_STATUSES = new Set(["queued", "building", "deploying", "starting"]);
const HIDDEN_DEPLOYMENT_STATUSES = new Set(["terminated"]);

function isVisibleDeployment(item) {
  return !!item && !HIDDEN_DEPLOYMENT_STATUSES.has(String(item.status || ""));
}

function mergeStampedDeployment(list, deployment) {
  if (!Array.isArray(list) || !deployment?.id) return list;
  if (!isVisibleDeployment(deployment)) {
    return list.filter((item) => item?.id !== deployment.id);
  }

  const stampedDeployment = stampUptimeSnapshot(deployment);
  let found = false;
  const nextList = list.map((item) => {
    if (item?.id !== stampedDeployment.id) return item;
    found = true;
    return {
      ...item,
      ...stampedDeployment,
    };
  });

  return found ? nextList : list;
}

function statusBadgeClass(status) {
  if (status === "live") return "badge badgeOk";
  if (ACTIVE_DEPLOYMENT_STATUSES.has(status)) return "badge badgeWorking";
  if (status === "stopped") return "badge badgeStopped";
  if (status === "failed") return "badge badgeFailed";
  return "badge";
}

function formatActionLabel(actionType, sourceType) {
  if (actionType === "login") return "User login";
  if (actionType === "logout") return "User logout";
  if (actionType === "upload") {
    return sourceType === "github" ? "GitHub deploy started" : "ZIP upload started";
  }
  if (actionType === "profile_update") return "Profile updated";
  if (actionType === "password_reset") return "Password reset";
  if (actionType === "account_delete") return "Account deleted";
  if (actionType === "admin_lock") return "Account locked by admin";
  if (actionType === "admin_unlock") return "Account unlocked by admin";

  return String(actionType || "activity")
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatActionMeta(action) {
  const details = action?.details || {};
  const parts = [];

  if (action?.ip_address) parts.push(`IP: ${action.ip_address}`);
  if (action?.source_type) parts.push(`Source: ${action.source_type.toUpperCase()}`);
  if (details?.repoFullName) parts.push(`Repo: ${details.repoFullName}`);
  if (details?.fileName) parts.push(`File: ${details.fileName}`);
  if (details?.username) parts.push(`User: ${details.username}`);
  if (details?.adminUsername) parts.push(`Admin: ${details.adminUsername}`);

  return parts;
}

export default function App() {
  const [mode, setMode] = useState("login");
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState(null);
  const [toast, setToast] = useState(null);
  const [theme, setTheme] = useState(() => {
    if (typeof window === "undefined") return "light";
    return window.localStorage.getItem("cloud-deploy-theme") || "light";
  });

  const [deployments, setDeployments] = useState([]);
  const [deploymentsLoading, setDeploymentsLoading] = useState(false);
  const [selectedDeploymentId, setSelectedDeploymentId] = useState(null);
  const [selectedDeployment, setSelectedDeployment] = useState(null);
  const [deploymentProgress, setDeploymentProgress] = useState(null);
  const [deploymentLogs, setDeploymentLogs] = useState([]);
  const [deploymentDetailsLoading, setDeploymentDetailsLoading] = useState(false);
  const [detailLogsOpen, setDetailLogsOpen] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [instanceActionId, setInstanceActionId] = useState(null);
  const [adminOverview, setAdminOverview] = useState({ summary: null, users: [], deployments: [] });
  const [adminLoading, setAdminLoading] = useState(false);
  const [selectedAdminUserId, setSelectedAdminUserId] = useState(null);
  const [adminUserDetail, setAdminUserDetail] = useState(null);
  const [adminUserLoading, setAdminUserLoading] = useState(false);
  const [adminUserActionId, setAdminUserActionId] = useState(null);
  const [adminUserQuery, setAdminUserQuery] = useState("");
  const [adminUserSort, setAdminUserSort] = useState("recent");
  const [activityExpanded, setActivityExpanded] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileDeleting, setProfileDeleting] = useState(false);
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [passwordUpdating, setPasswordUpdating] = useState(false);
  const [profileActionsLoading, setProfileActionsLoading] = useState(false);
  const [profileActions, setProfileActions] = useState([]);
  const [profileForm, setProfileForm] = useState({
    username: "",
    firstName: "",
    lastName: "",
    email: "",
  });
  const [uptimeNow, setUptimeNow] = useState(Date.now());
  const detailsOpen = !!selectedDeploymentId;
  const canDeleteOwnAccount = user?.role !== "admin";
  const hasActiveDeployment = useMemo(
    () => deployments.some((deployment) => ACTIVE_DEPLOYMENT_STATUSES.has(String(deployment?.status || ""))),
    [deployments]
  );
  const deploymentElapsedSeconds = useMemo(() => {
    if (!selectedDeployment) return null;

    const startedAt =
      toTimestamp(selectedDeployment.started_at) ||
      toTimestamp(selectedDeployment.created_at);
    if (!startedAt) return null;

    const endedAt =
      toTimestamp(selectedDeployment.finished_at) ||
      (ACTIVE_DEPLOYMENT_STATUSES.has(String(selectedDeployment.status || "")) ? uptimeNow : 0);

    if (!endedAt || endedAt < startedAt) return null;
    return Math.floor((endedAt - startedAt) / 1000);
  }, [selectedDeployment, uptimeNow]);

  const showToast = (type, text) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 3500);
  };

  const recoverFromAdminForbidden = async (fallbackMessage) => {
    const currentUser = await refreshMe();

    if (currentUser?.role === "admin") {
      showToast("bad", fallbackMessage || "Admin access was denied.");
      return true;
    }

    showToast("bad", "Admin access was denied. Showing the standard dashboard instead.");
    setAdminOverview({ summary: null, users: [], deployments: [] });
    setSelectedAdminUserId(null);
    setAdminUserDetail(null);
    setActivityExpanded(false);
    await fetchDeployments();
    return true;
  };

  const refreshMe = async () => {
    try {
      const r = await api.get("/me");
      setUser(r.data.user);
      return r.data.user;
    } catch {
      setUser(null);
      return null;
    }
  };

  const syncDeploymentSnapshot = (deployment) => {
    if (!deployment?.id) return;

    setDeployments((current) => mergeStampedDeployment(current, deployment));
    setAdminOverview((current) => ({
      ...current,
      deployments: mergeStampedDeployment(current?.deployments || [], deployment),
    }));
    setAdminUserDetail((current) => {
      if (!current) return current;
      return {
        ...current,
        deployments: mergeStampedDeployment(current.deployments || [], deployment),
      };
    });
  };

  const afterDeploymentQueued = async (deployment, successMessage) => {
    if (!deployment?.id) {
      if (successMessage) showToast("ok", successMessage);
      return;
    }

    syncDeploymentSnapshot(deployment);
    setSelectedDeploymentId(deployment.id);
    setSelectedDeployment(stampUptimeSnapshot(deployment));
    setDeploymentProgress(null);
    setDeploymentLogs([]);
    setDetailLogsOpen(false);

    if (successMessage) showToast("ok", successMessage);

    Promise.all([
      fetchDeployments({ silent: true }),
      fetchDeploymentDetails(deployment.id, { silent: true }),
    ]).catch(() => {
      // Follow-up refresh failures should not turn a successful queue action into a visible error.
    });
  };

  const recoverUploadFromLatestDeployment = async (queuedAfterMs) => {
    const refreshedDeployments = await fetchDeployments({ silent: true });
    const latestDeployment = [...(refreshedDeployments || [])]
      .filter((deployment) => toTimestamp(deployment?.created_at) >= queuedAfterMs - 5000)
      .sort((left, right) => toTimestamp(right?.created_at) - toTimestamp(left?.created_at))[0];

    if (!latestDeployment?.id) return false;

    await afterDeploymentQueued(
      latestDeployment,
      "Upload completed. The browser lost the first response, so the deployment was reopened automatically."
    );
    return true;
  };

  const fetchDeployments = async (options = {}) => {
    const { silent = false } = options;
    try {
      if (!silent) setDeploymentsLoading(true);
      const r = await api.get("/deployments");
      const nextDeployments = (r.data.deployments || [])
        .filter(isVisibleDeployment)
        .map(stampUptimeSnapshot);
      setDeployments(nextDeployments);
      return nextDeployments;
    } catch (err) {
      if (!silent) {
        showToast("bad", err?.response?.data?.message || "Failed to load deployments");
      }
      return [];
    } finally {
      if (!silent) setDeploymentsLoading(false);
    }
  };


  const fetchAdminOverview = async (actor = user) => {
    if (actor?.role !== "admin") {
      setAdminOverview({ summary: null, users: [], deployments: [] });
      setSelectedAdminUserId(null);
      setAdminUserDetail(null);
      return;
    }

    try {
      setAdminLoading(true);
      const r = await api.get("/admin/overview");
      const nextUsers = r.data.users || [];
      setAdminOverview({
        summary: r.data.summary || null,
        users: nextUsers,
        deployments: (r.data.deployments || []).filter(isVisibleDeployment),
      });
      setSelectedAdminUserId((current) => {
        if (current && nextUsers.some((account) => account.id === current)) return current;
        return nextUsers.find((account) => account.role !== "admin")?.id || nextUsers[0]?.id || null;
      });
    } catch (err) {
      if (err?.response?.status === 403) {
        await recoverFromAdminForbidden(err?.response?.data?.message || "Failed to load admin overview");
        return;
      }
      showToast("bad", err?.response?.data?.message || "Failed to load admin overview");
    } finally {
      setAdminLoading(false);
    }
  };

  const fetchDeploymentDetails = async (deploymentId, options = {}) => {
    const { silent = false } = options;
    try {
      if (!silent) setDeploymentDetailsLoading(true);
      setSelectedDeploymentId(deploymentId);
      const r = await api.get(`/deployments/${deploymentId}`);
      const nextDeployment = isVisibleDeployment(r.data.deployment)
        ? stampUptimeSnapshot(r.data.deployment)
        : null;
      if (!nextDeployment) {
        closeDeploymentDetails();
        return;
      }
      setSelectedDeployment(nextDeployment);
      setDeploymentProgress(r.data.progress || null);
      syncDeploymentSnapshot(nextDeployment);
      setDeploymentLogs(r.data.logs || []);
    } catch (err) {
      if (err?.response?.status === 404) {
        closeDeploymentDetails();
        return;
      }
      if (!silent) {
        showToast("bad", err?.response?.data?.message || "Failed to load deployment details");
      }
    } finally {
      if (!silent) setDeploymentDetailsLoading(false);
    }
  };


  const fetchAdminUserDetail = async (targetUserId = selectedAdminUserId, actor = user) => {
    if (actor?.role !== "admin" || !targetUserId) {
      setAdminUserDetail(null);
      return;
    }

    try {
      setAdminUserLoading(true);
      const r = await api.get(`/admin/users/${targetUserId}`);
      setAdminUserDetail({
        user: r.data.user || null,
        deployments: (r.data.deployments || [])
          .filter(isVisibleDeployment)
          .map(stampUptimeSnapshot),
        actions: r.data.actions || [],
      });
    } catch (err) {
      if (err?.response?.status === 403) {
        await recoverFromAdminForbidden(err?.response?.data?.message || "Failed to load user details");
        return;
      }
      showToast("bad", err?.response?.data?.message || "Failed to load user details");
    } finally {
      setAdminUserLoading(false);
    }
  };

  const setAdminUserLockState = async (targetUserId, action) => {
    try {
      setAdminUserActionId(`${action}-${targetUserId}`);
      const r = await api.post(`/admin/users/${targetUserId}/${action}`);
      showToast("ok", r.data.message || `User ${action}ed successfully.`);
      await fetchAdminOverview();
      await fetchAdminUserDetail(targetUserId);
    } catch (err) {
      if (err?.response?.status === 403) {
        await recoverFromAdminForbidden(err?.response?.data?.message || `Failed to ${action} user`);
        return;
      }
      showToast("bad", err?.response?.data?.message || `Failed to ${action} user`);
    } finally {
      setAdminUserActionId(null);
    }
  };

  const closeDeploymentDetails = () => {
    setSelectedDeploymentId(null);
    setSelectedDeployment(null);
    setDeploymentProgress(null);
    setDeploymentLogs([]);
    setDetailLogsOpen(false);
    setDeploymentDetailsLoading(false);
  };

  const deleteDeployment = async (deploymentId) => {
    const ok = window.confirm("Are you sure you want to delete this deployment?");
    if (!ok) return;

    try {
      setDeletingId(deploymentId);
      await api.delete(`/deployments/${deploymentId}`);
      showToast("ok", "Deployment deleted successfully.");
      await fetchDeployments();
      await fetchAdminOverview();

      if (selectedDeploymentId === deploymentId) {
        setSelectedDeploymentId(null);
        setSelectedDeployment(null);
        setDeploymentProgress(null);
        setDeploymentLogs([]);
        setDetailLogsOpen(false);
      }
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to delete deployment");
    } finally {
      setDeletingId(null);
    }
  };

  const startDeploymentInstance = async (deploymentId) => {
    try {
      setInstanceActionId(`start-${deploymentId}`);
      const r = await api.post(`/deployments/${deploymentId}/start`);
      showToast("ok", r.data.message || "Instance started successfully.");
      await fetchDeployments();
      await fetchAdminOverview();
      await fetchDeploymentDetails(deploymentId);
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to start instance");
    } finally {
      setInstanceActionId(null);
    }
  };

  const stopDeploymentInstance = async (deploymentId) => {
    try {
      setInstanceActionId(`stop-${deploymentId}`);
      const r = await api.post(`/deployments/${deploymentId}/stop`);
      showToast("ok", r.data.message || "Instance stopped successfully.");
      await fetchDeployments();
      await fetchAdminOverview();

      if (selectedDeploymentId === deploymentId) {
        await fetchDeploymentDetails(deploymentId);
      }
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to stop instance");
    } finally {
      setInstanceActionId(null);
    }
  };


  const terminateDeploymentInstance = async (deploymentId) => {
    const ok = window.confirm("Terminate this EC2 instance permanently?");
    if (!ok) return;

    try {
      setInstanceActionId(`terminate-${deploymentId}`);
      const r = await api.post(`/deployments/${deploymentId}/terminate`);
      showToast("ok", r.data.message || "Instance terminated successfully.");
      await fetchDeployments();
      await fetchAdminOverview();

      if (selectedDeploymentId === deploymentId) {
        await fetchDeploymentDetails(deploymentId);
      }
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to terminate instance");
    } finally {
      setInstanceActionId(null);
    }
  };

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem("cloud-deploy-theme", theme);
  }, [theme]);

  useEffect(() => {
    refreshMe().finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setUptimeNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!detailsOpen && !profileOpen) return undefined;

    const onKeyDown = (event) => {
      if (event.key !== "Escape") return;
      if (profileOpen) {
        setProfileOpen(false);
        return;
      }
      closeDeploymentDetails();
    };

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [detailsOpen, profileOpen]);

  useEffect(() => {
    if (!selectedDeploymentId || !detailsOpen) return undefined;

    if (!ACTIVE_DEPLOYMENT_STATUSES.has(String(selectedDeployment?.status || ""))) return undefined;

    const timer = window.setInterval(() => {
      fetchDeploymentDetails(selectedDeploymentId, { silent: true });
    }, 3000);

    return () => window.clearInterval(timer);
  }, [detailsOpen, selectedDeployment?.status, selectedDeploymentId]);

  useEffect(() => {
    if (!user || user.role === "admin") return undefined;
    if (!hasActiveDeployment && !ACTIVE_DEPLOYMENT_STATUSES.has(String(selectedDeployment?.status || ""))) {
      return undefined;
    }

    const timer = window.setInterval(() => {
      fetchDeployments({ silent: true });
    }, 3000);

    return () => window.clearInterval(timer);
  }, [hasActiveDeployment, selectedDeployment?.status, user]);

  useEffect(() => {
    if (deploymentProgress?.errorMessage) {
      setDetailLogsOpen(true);
    }
  }, [deploymentProgress?.errorMessage]);

  const [loginUsername, setLoginUsername] = useState("");
  const [loginPassword, setLoginPassword] = useState("");

  const doLogin = async (e) => {
    e.preventDefault();
    try {
      await api.post("/login", { username: loginUsername, password: loginPassword });
      const currentUser = await refreshMe();
      if (currentUser) {
        setProfileForm({
          username: currentUser.username || "",
          firstName: currentUser.firstName || "",
          lastName: currentUser.lastName || "",
          email: currentUser.email || "",
        });
      }
      if (currentUser?.role === "admin") {
        await fetchAdminOverview(currentUser);
      } else {
        await fetchDeployments();
      }
      showToast("ok", "Logged in successfully.");
    } catch (err) {
      showToast("bad", err?.response?.data?.message || err.message);
    }
  };

  const [regUsername, setRegUsername] = useState("");
  const [regEmail, setRegEmail] = useState("");
  const [regFirst, setRegFirst] = useState("");
  const [regLast, setRegLast] = useState("");
  const [regPass, setRegPass] = useState("");
  const [regPass2, setRegPass2] = useState("");
  const [registering, setRegistering] = useState(false);
  const [forgotEmail, setForgotEmail] = useState("");
  const [requestingReset, setRequestingReset] = useState(false);
  const [resetEmail, setResetEmail] = useState("");
  const [resetOtp, setResetOtp] = useState("");
  const [resetPass, setResetPass] = useState("");
  const [resetPass2, setResetPass2] = useState("");
  const [resettingPassword, setResettingPassword] = useState(false);
  const [passwordForm, setPasswordForm] = useState({
    currentPassword: "",
    newPassword: "",
    confirmPassword: "",
  });
  const [deleteOtp, setDeleteOtp] = useState("");
  const [deleteOtpRequested, setDeleteOtpRequested] = useState(false);
  const [requestingDeleteOtp, setRequestingDeleteOtp] = useState(false);

  const doRegister = async (e) => {
    e.preventDefault();
    if (!regEmail.trim()) return showToast("bad", "Email is required.");
    if (regPass !== regPass2) return showToast("bad", "Passwords do not match.");
    if (regPass.length < 6) return showToast("bad", "Password should be at least 6 characters.");

    try {
      setRegistering(true);
      await api.post("/register", {
        username: regUsername,
        email: regEmail.trim(),
        firstName: regFirst,
        lastName: regLast,
        password: regPass,
        confirmPassword: regPass2,
      });
      setMode("login");
      setLoginUsername(regUsername.trim());
      setLoginPassword("");
      setRegEmail("");
      setRegFirst("");
      setRegLast("");
      setRegUsername("");
      setRegPass("");
      setRegPass2("");
      showToast("ok", "Account created successfully.");
    } catch (err) {
      showToast("bad", err?.response?.data?.message || err.message);
    } finally {
      setRegistering(false);
    }
  };

  const doForgotPasswordRequest = async (e) => {
    e.preventDefault();
    if (!forgotEmail.trim()) return showToast("bad", "Enter your account email.");

    try {
      setRequestingReset(true);
      const r = await api.post("/forgot-password/request", {
        email: forgotEmail.trim(),
      });

      setResetEmail(forgotEmail.trim());
      setResetOtp("");
      setResetPass("");
      setResetPass2("");
      setMode("reset");
      showToast("ok", r.data.message || "OTP sent to your email.");
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to send OTP email");
    } finally {
      setRequestingReset(false);
    }
  };

  const doResetPassword = async (e) => {
    e.preventDefault();

    if (!resetEmail.trim()) return showToast("bad", "Email is required.");
    if (!resetOtp.trim()) return showToast("bad", "OTP is required.");
    if (resetPass !== resetPass2) return showToast("bad", "Passwords do not match.");
    if (resetPass.length < 6) return showToast("bad", "Password should be at least 6 characters.");

    try {
      setResettingPassword(true);
      const r = await api.post("/forgot-password/reset", {
        email: resetEmail.trim(),
        otp: resetOtp.trim(),
        password: resetPass,
        confirmPassword: resetPass2,
      });

      showToast("ok", r.data.message || "Password reset successful. Log in with your username.");
      setMode("login");
      setLoginUsername("");
      setLoginPassword("");
      setForgotEmail("");
      setResetEmail("");
      setResetOtp("");
      setResetPass("");
      setResetPass2("");
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to reset password");
    } finally {
      setResettingPassword(false);
    }
  };

  const doLogout = async () => {
    try {
      await api.post("/logout");
    } catch {}
    setUser(null);
    setMode("login");
    setDeployments([]);
    setSelectedDeployment(null);
    setDeploymentProgress(null);
    setDeploymentLogs([]);
    setSelectedDeploymentId(null);
    setAdminOverview({ summary: null, users: [], deployments: [] });
    setSelectedAdminUserId(null);
    setAdminUserDetail(null);
    setActivityExpanded(false);
    setProfileOpen(false);
    setProfileActions([]);
    setProfileForm({ username: "", firstName: "", lastName: "", email: "" });
    showToast("ok", "Logged out.");
  };

  const loadProfileActions = async () => {
    try {
      setProfileActionsLoading(true);
      const r = await api.get("/profile/actions");
      setProfileActions(r.data.actions || []);
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to load user actions");
    } finally {
      setProfileActionsLoading(false);
    }
  };

  const openProfile = async () => {
    if (!user) return;
    setProfileForm({
      username: user.username || "",
      firstName: user.firstName || "",
      lastName: user.lastName || "",
      email: user.email || "",
    });
    setDeleteOtp("");
    setDeleteOtpRequested(false);
    setPasswordDialogOpen(false);
    setPasswordForm({ currentPassword: "", newPassword: "", confirmPassword: "" });
    setProfileOpen(true);
    await loadProfileActions();
  };

  const closeProfile = () => {
    setProfileOpen(false);
    setPasswordDialogOpen(false);
  };

  const saveProfile = async (e) => {
    e.preventDefault();
    if (!profileForm.username.trim()) {
      showToast("bad", "Username is required.");
      return;
    }

    try {
      setProfileSaving(true);
      const r = await api.patch("/profile", {
        username: profileForm.username.trim(),
        firstName: profileForm.firstName.trim(),
        lastName: profileForm.lastName.trim(),
      });
      setUser(r.data.user || null);
      setProfileForm({
        username: r.data.user?.username || "",
        firstName: r.data.user?.firstName || "",
        lastName: r.data.user?.lastName || "",
        email: r.data.user?.email || profileForm.email,
      });
      if ((r.data.user || user)?.role === "admin") {
        await fetchAdminOverview(r.data.user || user);
        if (selectedAdminUserId) await fetchAdminUserDetail(selectedAdminUserId, r.data.user || user);
      }
      await loadProfileActions();
      showToast("ok", r.data.message || "Profile updated.");
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to update profile");
    } finally {
      setProfileSaving(false);
    }
  };

  const requestDeleteOtp = async () => {
    try {
      setRequestingDeleteOtp(true);
      const r = await api.post("/profile/delete/request");
      setDeleteOtpRequested(true);
      showToast("ok", r.data.message || "Deletion OTP sent to your email.");
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to request deletion OTP");
    } finally {
      setRequestingDeleteOtp(false);
    }
  };

  const updatePassword = async (e) => {
    e.preventDefault();

    if (!passwordForm.currentPassword) return showToast("bad", "Current password is required.");
    if (!passwordForm.newPassword) return showToast("bad", "New password is required.");
    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      return showToast("bad", "New passwords do not match.");
    }
    if (passwordForm.newPassword.length < 6) {
      return showToast("bad", "New password should be at least 6 characters.");
    }

    try {
      setPasswordUpdating(true);
      const r = await api.post("/profile/password", {
        currentPassword: passwordForm.currentPassword,
        newPassword: passwordForm.newPassword,
        confirmPassword: passwordForm.confirmPassword,
      });
      showToast("ok", r.data.message || "Password updated successfully.");
      setPasswordDialogOpen(false);
      setPasswordForm({ currentPassword: "", newPassword: "", confirmPassword: "" });
      await loadProfileActions();
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to update password");
    } finally {
      setPasswordUpdating(false);
    }
  };

  const deleteAccount = async () => {
    if (!deleteOtp.trim()) return showToast("bad", "Enter the OTP sent to your email.");

    try {
      setProfileDeleting(true);
      const r = await api.post("/profile/delete/verify", {
        otp: deleteOtp.trim(),
      });
      showToast("ok", r.data.message || "Account deleted.");
      setDeleteOtp("");
      setDeleteOtpRequested(false);
      setProfileOpen(false);
      setUser(null);
      setMode("login");
      setDeployments([]);
      setSelectedDeployment(null);
      setDeploymentProgress(null);
      setDeploymentLogs([]);
      setSelectedDeploymentId(null);
      setAdminOverview({ summary: null, users: [], deployments: [] });
      setSelectedAdminUserId(null);
      setAdminUserDetail(null);
      setActivityExpanded(false);
      setProfileActions([]);
      setProfileForm({ username: "", firstName: "", lastName: "", email: "" });
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to delete account");
    } finally {
      setProfileDeleting(false);
    }
  };

  const authTitle =
    mode === "login"
      ? "Welcome back"
      : mode === "register"
        ? "Create your account"
        : mode === "forgot"
          ? "Forgot password"
          : "Verify OTP and reset";

  const authSubtitle =
    mode === "login"
      ? "Login to continue"
      : mode === "register"
        ? "Register to get started"
        : mode === "forgot"
          ? "We will send a one-time code to your email"
          : "Enter the OTP from your email and choose a new password";

  const [zipFile, setZipFile] = useState(null);
  const [uploading, setUploading] = useState(false);

  const uploadZip = async () => {
    if (!zipFile) return showToast("bad", "Select a .zip first.");

    const fd = new FormData();
    fd.append("file", zipFile);
    setUploading(true);
    const uploadStartedAt = Date.now();

    try {
      const r = await api.post("/upload", fd, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      setZipFile(null);

      const el = document.getElementById("zipInput");
      if (el) el.value = "";

      await afterDeploymentQueued(r.data?.deployment, r.data.message || "Uploaded!");
    } catch (err) {
      const existingDeploymentId = err?.response?.data?.deployment?.id;
      if (err?.response?.status === 409 && existingDeploymentId) {
        showToast("bad", err?.response?.data?.message || "This ZIP was already uploaded.");
        try {
          await Promise.all([
            fetchDeployments({ silent: true }),
            fetchDeploymentDetails(existingDeploymentId, { silent: true }),
          ]);
        } catch {}
        return;
      }
      if (!err?.response) {
        const recovered = await recoverUploadFromLatestDeployment(uploadStartedAt);
        if (recovered) return;
      }
      showToast("bad", err?.response?.data?.message || err.message);
    } finally {
      setUploading(false);
    }
  };

  const [ghStatus, setGhStatus] = useState({ configured: false, connected: false });
  const [repos, setRepos] = useState([]);
  const [repoLoading, setRepoLoading] = useState(false);
  const [repoQuery, setRepoQuery] = useState("");
  const [selectedRepo, setSelectedRepo] = useState(null);
  const [deployingRepo, setDeployingRepo] = useState(false);

  const loadGithubStatus = async () => {
    try {
      const r = await api.get("/github/status");
      setGhStatus(r.data);
      return r.data;
    } catch {
      setGhStatus({ configured: false, connected: false });
      return { configured: false, connected: false };
    }
  };

  const fetchRepos = async () => {
    setRepoLoading(true);
    try {
      const r = await api.get("/github/repos");
      setRepos(r.data.repos || []);
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to load repos");
    } finally {
      setRepoLoading(false);
    }
  };

  useEffect(() => {
    if (!user) return;

    if (user.role === "admin") {
      fetchAdminOverview();
      setDeployments([]);
      setDeploymentProgress(null);
      setRepos([]);
      setSelectedRepo(null);
      setRepoQuery("");
      setGhStatus({ configured: false, connected: false });
    } else {
      fetchDeployments();
      setAdminOverview({ summary: null, users: [], deployments: [] });
      setSelectedAdminUserId(null);
      setAdminUserDetail(null);

      loadGithubStatus().then((s) => {
        if (s.connected) fetchRepos();
        if (!s.connected) {
          setRepos([]);
          setSelectedRepo(null);
          setRepoQuery("");
        }
      });
    }
  }, [user]);

  useEffect(() => {
    if (user) {
      setProfileForm({
        username: user.username || "",
        firstName: user.firstName || "",
        lastName: user.lastName || "",
        email: user.email || "",
      });
    } else {
      setProfileForm({ username: "", firstName: "", lastName: "", email: "" });
    }
  }, [user]);

  useEffect(() => {
    if (user?.role !== "admin" || !selectedAdminUserId) return;
    setActivityExpanded(false);
    fetchAdminUserDetail(selectedAdminUserId, user);
  }, [user, selectedAdminUserId]);

  const connectGithub = async () => {
    const s = await loadGithubStatus();
    if (!s.configured) return showToast("bad", "GitHub OAuth not configured on server.");
    window.location.href = "/api/github/start";
  };

  const disconnectGithub = async () => {
    try {
      await api.post("/github/disconnect");
      setGhStatus((x) => ({ ...x, connected: false }));
      setRepos([]);
      setSelectedRepo(null);
      setRepoQuery("");
      showToast("ok", "GitHub disconnected.");
    } catch (err) {
      showToast("bad", err?.response?.data?.message || err.message);
    }
  };

  const switchGithub = async () => {
    await disconnectGithub();
    window.open("https://github.com/logout", "_blank");
    showToast("ok", "In new tab: logout/login GitHub, then click Connect GitHub again.");
  };

  const deploySelectedRepo = async () => {
    if (!selectedRepo) return showToast("bad", "Select a repository first.");

    try {
      setDeployingRepo(true);
      const r = await api.post("/github/deploy", {
        repoFullName: selectedRepo.full_name,
        ref: selectedRepo.default_branch,
      });

      await afterDeploymentQueued(r.data?.deployment, r.data.message || "GitHub deployment started!");
    } catch (err) {
      showToast("bad", err?.response?.data?.message || "Failed to start GitHub deployment");
    } finally {
      setDeployingRepo(false);
    }
  };

  const filteredRepos = useMemo(() => {
    const q = repoQuery.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter((r) => r.full_name.toLowerCase().includes(q));
  }, [repos, repoQuery]);

  const filteredAdminUsers = useMemo(() => {
    const query = adminUserQuery.trim().toLowerCase();
    const nextUsers = [...(adminOverview.users || [])].filter((account) => {
      if (!query) return true;

      return [
        account.username,
        account.email,
        account.role,
      ].some((value) => String(value || "").toLowerCase().includes(query));
    });

    nextUsers.sort((left, right) => {
      if (adminUserSort === "az") {
        return String(left.username || "").localeCompare(String(right.username || ""));
      }
      if (adminUserSort === "za") {
        return String(right.username || "").localeCompare(String(left.username || ""));
      }

      return toTimestamp(right.createdAt) - toTimestamp(left.createdAt);
    });

    return nextUsers;
  }, [adminOverview.users, adminUserQuery, adminUserSort]);

  const topRight = useMemo(() => {
    const themeToggle = (
      <button
        type="button"
        className="themeToggle"
        onClick={() => setTheme((current) => current === "dark" ? "light" : "dark")}
      >
        <span className="themeToggleIcon" aria-hidden="true">{theme === "dark" ? "🌙" : "☀️"}</span>
        <span className="themeToggleLabel">{theme === "dark" ? "Dark" : "Light"}</span>
      </button>
    );

    if (!user) {
      return <div className="topActions">{themeToggle}</div>;
    }

    return (
      <div className="topActions">
        {themeToggle}
        <div className="who">
          <div className="whoName">
            {(user.firstName || user.username)} {(user.lastName || "")}
          </div>
          <div className="whoSub">@{user.username} • {String(user.role || "user").toUpperCase()}</div>
        </div>
        <Button variant="ghost" onClick={openProfile}>Profile</Button>
      </div>
    );
  }, [theme, user]);

  if (loading) {
    return (
      <div className="shell">
        <div className="loader">Loading…</div>
      </div>
    );
  }

  return (
    <div className="shell">
      <div className="bgGlow" />
      <div className="container">
        <div className="topbar">
          <div className="brand">
            <div className="brandLogo">☁</div>
            <div>
              <div className="brandTitle">Cloud Deploy Portal</div>
              <div className="brandSub">Deployment operations, account controls, and admin oversight</div>
            </div>
          </div>
          <div className="topbarRight">{topRight}</div>
        </div>

        {toast && (
          <div className={cx("toast", toast.type === "ok" ? "toast-ok" : "toast-bad")}>
            {toast.text}
          </div>
        )}

        {!user ? (
          <div className="authWrap">
            <Card
              className="authCard"
              title={authTitle}
              subtitle={authSubtitle}
              right={
                mode !== "forgot" && mode !== "reset" ? (
                  <div className="seg">
                    <button
                      className={cx("segBtn", mode === "login" && "segActive")}
                      onClick={() => setMode("login")}
                      type="button"
                    >
                      Login
                    </button>
                    <button
                      className={cx("segBtn", mode === "register" && "segActive")}
                      onClick={() => setMode("register")}
                      type="button"
                    >
                      Register
                    </button>
                  </div>
                ) : (
                  <Button variant="ghost" onClick={() => setMode("login")} type="button">
                    Back to Login
                  </Button>
                )
              }
            >
              {mode === "login" ? (
                <form className="form authForm" onSubmit={doLogin}>
                  <Input
                    label="Username"
                    value={loginUsername}
                    onChange={(e) => setLoginUsername(e.target.value)}
                    placeholder="Enter username"
                  />
                  <Input
                    label="Password"
                    type="password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Enter password"
                  />
                  <Button type="submit" className="full">Login</Button>
                  <div className="authActions">
                    <button type="button" className="link" onClick={() => setMode("forgot")}>
                      Forgot password?
                    </button>
                  </div>
                  <div className="hint">
                    New here?{" "}
                    <button type="button" className="link" onClick={() => setMode("register")}>
                      Create an account
                    </button>
                  </div>
                </form>
              ) : mode === "register" ? (
                <form className="form authForm" onSubmit={doRegister}>
                  <div className="grid2">
                    <Input
                      label="First Name"
                      value={regFirst}
                      onChange={(e) => setRegFirst(e.target.value)}
                      placeholder="First name"
                    />
                    <Input
                      label="Last Name"
                      value={regLast}
                      onChange={(e) => setRegLast(e.target.value)}
                      placeholder="Last name"
                    />
                  </div>

                  <Input
                    label="Email"
                    type="email"
                    value={regEmail}
                    onChange={(e) => setRegEmail(e.target.value)}
                    placeholder="name@example.com"
                  />

                  <Input
                    label="Username"
                    value={regUsername}
                    onChange={(e) => setRegUsername(e.target.value)}
                    placeholder="Choose a username"
                  />

                  <div className="grid2">
                    <Input
                      label="Password"
                      type="password"
                      value={regPass}
                      onChange={(e) => setRegPass(e.target.value)}
                      placeholder="Min 6 chars"
                    />
                    <Input
                      label="Re-enter Password"
                      type="password"
                      value={regPass2}
                      onChange={(e) => setRegPass2(e.target.value)}
                      placeholder="Repeat password"
                    />
                  </div>

                  <Button type="submit" className="full">Create Account</Button>
                  <div className="hint">
                    Already have an account?{" "}
                    <button type="button" className="link" onClick={() => setMode("login")}>
                      Login
                    </button>
                  </div>
                </form>
              ) : mode === "forgot" ? (
                <form className="form authForm" onSubmit={doForgotPasswordRequest}>
                  <Input
                    label="Email"
                    type="email"
                    value={forgotEmail}
                    onChange={(e) => setForgotEmail(e.target.value)}
                    placeholder="Enter your registered email"
                  />
                  <Button type="submit" className="full" disabled={requestingReset}>
                    {requestingReset ? "Sending OTP…" : "Send OTP"}
                  </Button>
                  <div className="hint">
                    Remembered it?{" "}
                    <button type="button" className="link" onClick={() => setMode("login")}>
                      Login
                    </button>
                  </div>
                </form>
              ) : (
                <form className="form authForm" onSubmit={doResetPassword}>
                  <Input
                    label="Email"
                    type="email"
                    value={resetEmail}
                    onChange={(e) => setResetEmail(e.target.value)}
                    placeholder="name@example.com"
                  />
                  <Input
                    label="OTP"
                    value={resetOtp}
                    onChange={(e) => setResetOtp(e.target.value)}
                    placeholder="Enter the code from your email"
                  />
                  <div className="grid2">
                    <Input
                      label="New Password"
                      type="password"
                      value={resetPass}
                      onChange={(e) => setResetPass(e.target.value)}
                      placeholder="Min 6 chars"
                    />
                    <Input
                      label="Confirm New Password"
                      type="password"
                      value={resetPass2}
                      onChange={(e) => setResetPass2(e.target.value)}
                      placeholder="Repeat new password"
                    />
                  </div>
                  <Button type="submit" className="full" disabled={resettingPassword}>
                    {resettingPassword ? "Verifying OTP…" : "Verify OTP & Reset Password"}
                  </Button>
                  <div className="authActions authActionsSpread">
                    <button type="button" className="link" onClick={() => setMode("forgot")}>
                      Resend OTP
                    </button>
                    <button type="button" className="link" onClick={() => setMode("login")}>
                      Back to Login
                    </button>
                  </div>
                </form>
              )}
            </Card>
          </div>
        ) : (
          <>
            {user.role !== "admin" ? (
              <>
                <div className="gridDash">
                  <Card
                    className="topFeatureCard"
                    title="Upload ZIP"
                    subtitle="Upload your deployment ZIP file here"
                    right={<span className="badge">.zip only</span>}
                  >
                    <div className="row">
                      <input
                        id="zipInput"
                        className="file"
                        type="file"
                        accept=".zip"
                        onChange={(e) => setZipFile(e.target.files?.[0] || null)}
                      />
                      <Button onClick={uploadZip} disabled={uploading}>
                        {uploading ? "Uploading…" : "Upload"}
                      </Button>
                    </div>
                    <div className="small">Tip: Keep ZIP under 50MB.</div>
                  </Card>

                  <div className="orCol" aria-hidden="true">
                    <span className="orDivider" />
                    <div className="orBadge">OR</div>
                  </div>

                  <Card
                    className="topFeatureCard"
                    title="Connect GitHub"
                    subtitle="After connect, your repos will appear below"
                    right={
                      <span className={cx("badge", ghStatus.connected ? "badgeOk" : "") }>
                        {ghStatus.connected ? "Connected" : ghStatus.configured ? "Ready" : "Not configured"}
                      </span>
                    }
                  >
                    <div className="row ghActions">
                      <Button onClick={connectGithub}>
                        {ghStatus.connected ? "Reconnect" : "Connect"}
                      </Button>

                      {ghStatus.connected && (
                        <>
                          <Button variant="ghost" onClick={fetchRepos} disabled={repoLoading}>
                            {repoLoading ? "Refreshing…" : "Refresh"}
                          </Button>
                          <Button variant="ghost" onClick={disconnectGithub}>Disconnect</Button>
                          <Button variant="ghost" onClick={switchGithub}>Switch</Button>
                        </>
                      )}
                    </div>

                    {ghStatus.connected && (
                      <>
                        <div style={{ height: 10 }} />
                        <Input
                          label="Search repositories"
                          value={repoQuery}
                          onChange={(e) => setRepoQuery(e.target.value)}
                          placeholder="ex: username/project"
                        />
                        <div className="repoList">
                          {repoLoading && <div className="small">Loading repos…</div>}

                          {!repoLoading && filteredRepos.slice(0, 60).map((r) => (
                            <button
                              key={r.id}
                              className={cx("repoItem", selectedRepo?.id === r.id && "repoActive")}
                              onClick={() => setSelectedRepo(r)}
                              type="button"
                            >
                              <div className="repoName">{r.full_name}</div>
                              <div className="repoMeta">
                                {r.private ? "Private" : "Public"} • default: {r.default_branch}
                              </div>
                            </button>
                          ))}

                          {!repoLoading && filteredRepos.length === 0 && (
                            <div className="small">No repos found.</div>
                          )}
                        </div>

                        <div style={{ height: 12 }} />
                        <Button
                          onClick={deploySelectedRepo}
                          disabled={!selectedRepo || deployingRepo}
                          className="full"
                        >
                          {deployingRepo
                            ? "Starting Deployment…"
                            : selectedRepo
                              ? `Deploy Selected Repo (${selectedRepo.name})`
                              : "Select a Repo to Deploy"}
                        </Button>
                      </>
                    )}
                  </Card>
                </div>

                <div style={{ height: 18 }} />

                <Card
                  title="Recent Deployments"
                  subtitle="Your uploaded ZIP files and deployment history"
                  right={<span className="badge">{deployments.length}</span>}
                >
                  {deploymentsLoading ? (
                    <div className="small">Loading deployments…</div>
                  ) : deployments.length === 0 ? (
                    <div className="small">No deployments yet. Upload a ZIP to create your first deployment record.</div>
                  ) : (
                    <div style={{ display: "grid", gap: 12 }}>
                      {deployments.map((d) => (
                        <div
                          key={d.id}
                          style={{
                            border: "1px solid rgba(255,255,255,0.12)",
                            background: "rgba(0,0,0,0.14)",
                            borderRadius: 16,
                            padding: 14,
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: 14,
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ minWidth: 260, flex: 1 }}>
                            <div style={{ fontWeight: 800, fontSize: 15 }}>{d.project_name || "-"}</div>
                            <div className="small" style={{ marginTop: 4 }}>
                              File: {d.zip_file_name || "-"}
                            </div>
                            <div className="small">
                              Source: {d.source_type || "-"} • Deployment #{d.id}
                            </div>
                            <div className="small">
                              Created: {formatDate(d.created_at)}
                            </div>
                            <div className="small">SHA-256: {d.zip_sha256 || "-"}</div>
                            <div className="small">File size: {formatBytes(d.file_size_bytes)}</div>
                            <div className="small">EC2 uptime: {formatDuration(getLiveUptimeSeconds(d, uptimeNow))}</div>
                            {d.repo_full_name && (
                              <div className="small">
                                Repo: {d.repo_full_name} {d.default_branch ? `• branch: ${d.default_branch}` : ""}
                              </div>
                            )}
                          </div>

                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 10,
                              flexWrap: "wrap",
                            }}
                          >
                            <span className={statusBadgeClass(d.status)}>
                              {String(d.status || "unknown").toUpperCase()}
                            </span>

                            <Button variant="ghost" onClick={() => fetchDeploymentDetails(d.id)}>
                              View Details
                            </Button>

                            {d.instance_id && d.status !== "stopped" && d.status !== "starting" && (
                              <Button
                                variant="ghost"
                                onClick={() => stopDeploymentInstance(d.id)}
                                disabled={instanceActionId === `stop-${d.id}`}
                              >
                                {instanceActionId === `stop-${d.id}` ? "Stopping..." : "Stop"}
                              </Button>
                            )}

                            {d.instance_id && d.status === "stopped" && (
                              <Button
                                variant="ghost"
                                onClick={() => startDeploymentInstance(d.id)}
                                disabled={instanceActionId === `start-${d.id}`}
                              >
                                {instanceActionId === `start-${d.id}` ? "Starting..." : "Start"}
                              </Button>
                            )}

                            <Button
                              variant="ghost"
                              onClick={() => deleteDeployment(d.id)}
                              disabled={deletingId === d.id}
                            >
                              {deletingId === d.id ? "Deleting..." : "Delete"}
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </Card>
              </>
            ) : (
              <>
                <Card
                  title="Admin Portal"
                  subtitle="Select an individual user account to inspect their profile, deployments, account actions, and security status"
                  right={<span className="badge badgeOk">ADMIN</span>}
                >
                  <div className="adminSummaryGrid">
                    <div className="adminStatCard">
                      <div className="adminStatLabel">Admin account</div>
                      <div className="adminStatValue">{user.username}</div>
                      <div className="small">Created: {formatDate(user.createdAt)}</div>
                    </div>
                    <div className="adminStatCard">
                      <div className="adminStatLabel">Total users</div>
                      <div className="adminStatValue">{adminOverview.summary?.userCount ?? 0}</div>
                      <div className="small">Admins: {adminOverview.summary?.adminCount ?? 0}</div>
                    </div>
                    <div className="adminStatCard">
                      <div className="adminStatLabel">Deployments monitored</div>
                      <div className="adminStatValue">{adminOverview.summary?.deploymentCount ?? 0}</div>
                      <div className="small">Live now: {adminOverview.summary?.liveDeploymentCount ?? 0}</div>
                    </div>
                  </div>

                  <div className="adminPortalGrid">
                    <div className="adminSidebar">
                      <div className="adminSectionHead adminSectionHeadStack">
                        <div>
                          <div className="adminPanelTitle">Accounts</div>
                          <div className="small">Search users or sort the list by creation date or username.</div>
                        </div>
                        <div className="adminAccountFilters">
                          <input
                            className="input adminSearchInput"
                            type="search"
                            value={adminUserQuery}
                            onChange={(e) => setAdminUserQuery(e.target.value)}
                            placeholder="Search username or email"
                          />
                          <div className="adminSortGroup" role="tablist" aria-label="Sort users">
                            <button
                              type="button"
                              className={cx("adminSortButton", adminUserSort === "recent" && "adminSortButtonActive")}
                              onClick={() => setAdminUserSort("recent")}
                            >
                              Recent
                            </button>
                            <button
                              type="button"
                              className={cx("adminSortButton", adminUserSort === "az" && "adminSortButtonActive")}
                              onClick={() => setAdminUserSort("az")}
                            >
                              A-Z
                            </button>
                            <button
                              type="button"
                              className={cx("adminSortButton", adminUserSort === "za" && "adminSortButtonActive")}
                              onClick={() => setAdminUserSort("za")}
                            >
                              Z-A
                            </button>
                          </div>
                        </div>
                      </div>
                      {adminLoading ? (
                        <div className="small">Loading accounts…</div>
                      ) : filteredAdminUsers.length === 0 ? (
                        <div className="small">No accounts found.</div>
                      ) : (
                        <div className="adminAccountList">
                          {filteredAdminUsers.map((account) => (
                            <button
                              key={account.id}
                              type="button"
                              className={cx("adminAccountItem", selectedAdminUserId === account.id && "adminAccountItemActive")}
                              onClick={() => setSelectedAdminUserId(account.id)}
                            >
                              <div className="adminAccountHead">
                                <div>
                                  <div className="adminAccountName">{account.username}</div>
                                  <div className="small">{account.email || "-"}</div>
                                </div>
                                <span className={cx("badge", account.isLocked && "badgeWarn", account.role === "admin" && "badgeOk") }>
                                  {account.isLocked ? "LOCKED" : String(account.role || "user").toUpperCase()}
                                </span>
                              </div>
                              <div className="small">Created: {formatDate(account.createdAt)}</div>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="adminDetailPane">
                      {!selectedAdminUserId ? (
                        <div className="adminEmptyState">Select a user account to view details.</div>
                      ) : adminUserLoading ? (
                        <div className="adminEmptyState">Loading user details…</div>
                      ) : !adminUserDetail?.user ? (
                        <div className="adminEmptyState">User details are unavailable.</div>
                      ) : (
                        <>
                          <div className="adminUserHeader">
                            <div>
                              <div className="adminPrimary">{adminUserDetail.user.username}</div>
                              <div className="small">{adminUserDetail.user.email || "-"}</div>
                            </div>
                            <div className="adminUserActions">
                              <span className={cx("badge", adminUserDetail.user.isLocked && "badgeWarn", adminUserDetail.user.role === "admin" && "badgeOk") }>
                                {adminUserDetail.user.isLocked ? "LOCKED" : String(adminUserDetail.user.role || "user").toUpperCase()}
                              </span>
                              {adminUserDetail.user.role !== "admin" && !adminUserDetail.user.isLocked && (
                                <Button
                                  variant="ghost"
                                  onClick={() => setAdminUserLockState(adminUserDetail.user.id, "lock")}
                                  disabled={adminUserActionId === `lock-${adminUserDetail.user.id}`}
                                >
                                  {adminUserActionId === `lock-${adminUserDetail.user.id}` ? "Locking..." : "Lock User"}
                                </Button>
                              )}
                              {adminUserDetail.user.role !== "admin" && adminUserDetail.user.isLocked && (
                                <Button
                                  variant="ghost"
                                  onClick={() => setAdminUserLockState(adminUserDetail.user.id, "unlock")}
                                  disabled={adminUserActionId === `unlock-${adminUserDetail.user.id}`}
                                >
                                  {adminUserActionId === `unlock-${adminUserDetail.user.id}` ? "Unlocking..." : "Unlock User"}
                                </Button>
                              )}
                            </div>
                          </div>

                          <div className="adminDetailGrid">
                            <div className="adminStatCard">
                              <div className="adminStatLabel">Account created</div>
                              <div className="adminStatValue adminStatValueSmall">{formatDate(adminUserDetail.user.createdAt)}</div>
                            </div>
                            <div className="adminStatCard">
                              <div className="adminStatLabel">Password reset</div>
                              <div className="adminStatValue adminStatValueSmall">{formatDate(adminUserDetail.user.passwordResetAt)}</div>
                            </div>
                            <div className="adminStatCard">
                              <div className="adminStatLabel">Lock status</div>
                              <div className="adminStatValue adminStatValueSmall">{adminUserDetail.user.isLocked ? `Locked at ${formatDate(adminUserDetail.user.lockedAt)}` : "Active"}</div>
                            </div>
                          </div>

                          <div className="adminSection">
                            <div className="adminPanelTitle">User deployments</div>
                            {adminUserDetail.deployments.length === 0 ? (
                              <div className="small">This user has no deployments yet.</div>
                            ) : (
                              <div className="adminDeploymentList">
                                {adminUserDetail.deployments.map((deployment) => (
                                  <button
                                    key={deployment.id}
                                    type="button"
                                    className="adminDeploymentItem"
                                    onClick={() => fetchDeploymentDetails(deployment.id)}
                                  >
                                    <div className="adminMonitorTop">
                                      <div>
                                        <div className="adminPrimary">{deployment.project_name || "-"}</div>
                                        <div className="small">Deployment #{deployment.id}</div>
                                      </div>
                                      <span className={statusBadgeClass(deployment.status)}>
                                        {String(deployment.status || "unknown").toUpperCase()}
                                      </span>
                                    </div>
                                    <div className="small">File: {deployment.zip_file_name || "-"}</div>
                                    <div className="small">SHA-256: {deployment.zip_sha256 || "-"}</div>
                                    <div className="small">Started: {formatDate(deployment.instance_started_at)}</div>
                                    <div className="small">Stopped: {formatDate(deployment.instance_stopped_at)}</div>
                                    <div className="small">Uptime: {formatDuration(getLiveUptimeSeconds(deployment, uptimeNow))}</div>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>

                          <div className="adminSection">
                            <div className="adminSectionHead">
                              <div className="adminPanelTitle">Recent account activity</div>
                              <Button
                                variant="ghost"
                                type="button"
                                onClick={() => setActivityExpanded((value) => !value)}
                              >
                                {activityExpanded ? "Hide Activity" : "Expand Activity"}
                              </Button>
                            </div>
                            {!activityExpanded ? (
                              <div className="small">User actions are hidden until you expand them.</div>
                            ) : adminUserDetail.actions.length === 0 ? (
                              <div className="small">No recent user actions for this account.</div>
                            ) : (
                              <div className="adminLogList">
                                {adminUserDetail.actions.map((action) => (
                                  <div key={action.id} className="adminLogItem">
                                    <div className="adminLogTop">
                                      <div className="adminPrimary adminPrimarySmall">{formatActionLabel(action.action_type, action.source_type)}</div>
                                      <div className="small">{formatDate(action.created_at)}</div>
                                    </div>
                                    <div className="small">{formatActionMeta(action).join(" • ") || "No extra details"}</div>
                                    <div className="adminLogMessage">{action.user_agent || "User agent unavailable"}</div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                </Card>
              </>
            )}
          </>
        )}

        <div className="footer">
          © {new Date().getFullYear()} Cloud Deploy • Powered by Nginx + Node + React
        </div>
      </div>

      {profileOpen && (
        <div className="modalOverlay" onClick={closeProfile}>
          <div className="modalShell" onClick={(e) => e.stopPropagation()}>
            <div className="modalAura" />
            <div className="modalCard">
              <div className="modalHead">
                <div>
                  <div className="modalEyebrow">Profile Center</div>
                  <div className="modalTitle">{user?.username || "Profile"}</div>
                </div>
                <div className="modalHeadActions">
                  <span className={cx("badge", user?.role === "admin" && "badgeOk")}>{String(user?.role || "user").toUpperCase()}</span>
                  <button className="modalClose" type="button" onClick={closeProfile}>
                    Close
                  </button>
                </div>
              </div>

              <div className="modalBody">
                <div className="adminPortalGrid">
                  <div className="adminSidebar">
                    <div className="adminPanelTitle">Profile details</div>
                    <form className="form" onSubmit={saveProfile}>
                      <Input
                        label="Username"
                        value={profileForm.username}
                        onChange={(e) => setProfileForm((current) => ({ ...current, username: e.target.value }))}
                        placeholder="Enter username"
                      />
                      <Input
                        label="First name"
                        value={profileForm.firstName}
                        onChange={(e) => setProfileForm((current) => ({ ...current, firstName: e.target.value }))}
                        placeholder="Enter first name"
                      />
                      <Input
                        label="Last name"
                        value={profileForm.lastName}
                        onChange={(e) => setProfileForm((current) => ({ ...current, lastName: e.target.value }))}
                        placeholder="Enter last name"
                      />
                      <Input
                        label="Email"
                        value={profileForm.email}
                        readOnly
                        disabled
                      />
                      <Button type="submit" disabled={profileSaving}>
                        {profileSaving ? "Saving..." : "Save Profile"}
                      </Button>
                    </form>
                    <div className="adminSection">
                      <div className="adminPanelTitle">Account actions</div>
                      <div className="small">
                        {canDeleteOwnAccount
                          ? "Request a deletion OTP by email, then enter it to permanently delete the account."
                          : "Log out from the current session."}
                      </div>
                      <div className="adminUserActions profileActionRow" style={{ marginTop: 14, justifyContent: "flex-start" }}>
                        <Button
                          variant="ghost"
                          type="button"
                          onClick={() => setPasswordDialogOpen(true)}
                        >
                          Update Password
                        </Button>
                        {canDeleteOwnAccount && (
                          <>
                            <Button
                              variant="ghost"
                              type="button"
                              onClick={requestDeleteOtp}
                              disabled={requestingDeleteOtp || profileDeleting}
                            >
                              {requestingDeleteOtp ? "Sending OTP..." : "Delete Account"}
                            </Button>
                            {deleteOtpRequested && (
                              <>
                                <Input
                                  label="Delete OTP"
                                  value={deleteOtp}
                                  onChange={(e) => setDeleteOtp(e.target.value)}
                                  placeholder="Enter the deletion OTP"
                                />
                                <Button variant="ghost" type="button" onClick={deleteAccount} disabled={profileDeleting}>
                                  {profileDeleting ? "Deleting..." : "Confirm Delete"}
                                </Button>
                              </>
                            )}
                          </>
                        )}
                        <Button variant="ghost" type="button" onClick={doLogout}>Logout</Button>
                      </div>
                    </div>
                  </div>

                  <div className="adminDetailPane">
                    <div className="adminSectionHead">
                      <div>
                        <div className="adminPanelTitle">User actions</div>
                        <div className="small">Login, logout, ZIP uploads, GitHub deploys, password resets, and profile updates.</div>
                      </div>
                      <Button variant="ghost" type="button" onClick={loadProfileActions} disabled={profileActionsLoading}>
                        {profileActionsLoading ? "Refreshing..." : "Refresh"}
                      </Button>
                    </div>

                    {!profileActionsLoading && profileActions.length === 0 ? (
                      <div className="adminEmptyState">No user actions found yet.</div>
                    ) : profileActionsLoading && profileActions.length === 0 ? (
                      <div className="adminEmptyState">Loading user actions...</div>
                    ) : (
                      <div className="adminLogList">
                        {profileActions.map((action) => (
                          <div key={action.id} className="adminLogItem">
                            <div className="adminLogTop">
                              <div className="adminPrimary adminPrimarySmall">{formatActionLabel(action.action_type, action.source_type)}</div>
                              <div className="small">{formatDate(action.created_at)}</div>
                            </div>
                            <div className="small">{formatActionMeta(action).join(" • ") || "No extra details"}</div>
                            <div className="adminLogMessage">{action.user_agent || "User agent unavailable"}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {passwordDialogOpen && (
        <div className="modalOverlay" onClick={() => setPasswordDialogOpen(false)}>
          <div className="modalShell passwordModalShell" onClick={(e) => e.stopPropagation()}>
            <div className="modalAura" />
            <div className="modalCard">
              <div className="modalHead">
                <div>
                  <div className="modalEyebrow">Security</div>
                  <div className="modalTitle">Update Password</div>
                </div>
                <div className="modalHeadActions">
                  <button className="modalClose" type="button" onClick={() => setPasswordDialogOpen(false)}>
                    Close
                  </button>
                </div>
              </div>

              <div className="modalBody">
                <form className="form passwordForm" onSubmit={updatePassword}>
                  <Input
                    label="Current password"
                    type="password"
                    value={passwordForm.currentPassword}
                    onChange={(e) => setPasswordForm((current) => ({ ...current, currentPassword: e.target.value }))}
                    placeholder="Enter current password"
                  />
                  <Input
                    label="New password"
                    type="password"
                    value={passwordForm.newPassword}
                    onChange={(e) => setPasswordForm((current) => ({ ...current, newPassword: e.target.value }))}
                    placeholder="Enter new password"
                  />
                  <Input
                    label="Confirm new password"
                    type="password"
                    value={passwordForm.confirmPassword}
                    onChange={(e) => setPasswordForm((current) => ({ ...current, confirmPassword: e.target.value }))}
                    placeholder="Repeat new password"
                  />
                  <div className="passwordDialogActions">
                    <Button variant="ghost" type="button" onClick={() => setPasswordDialogOpen(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={passwordUpdating}>
                      {passwordUpdating ? "Updating..." : "Update Password"}
                    </Button>
                  </div>
                </form>
              </div>
            </div>
          </div>
        </div>
      )}

      {detailsOpen && (
        <div className="modalOverlay" onClick={closeDeploymentDetails}>
          <div className="modalShell" onClick={(e) => e.stopPropagation()}>
            <div className="modalAura" />
            <div className="modalCard">
              <div className="modalHead">
                <div>
                  <div className="modalEyebrow">Deployment Process</div>
                  <div className="modalTitle">
                    {selectedDeploymentId ? `Deployment #${selectedDeploymentId}` : "Deployment Details"}
                  </div>
                  <div className="modalSub">
                    Live-style process view for the selected deployment
                  </div>
                </div>
                <div className="modalHeadActions">
                  <button
                    type="button"
                    className="modalReload"
                    onClick={() => fetchDeploymentDetails(selectedDeploymentId)}
                    disabled={deploymentDetailsLoading || !selectedDeploymentId}
                    title="Reload"
                    aria-label="Reload"
                  >
                    <svg
                      className="modalReloadIcon"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <path
                        d="M20 12a8 8 0 1 1-2.34-5.66"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                      />
                      <path
                        d="M20 4v5h-5"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.9"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                  {selectedDeployment?.status ? (
                    <span className={statusBadgeClass(selectedDeployment.status)}>
                      {String(selectedDeployment.status).toUpperCase()}
                    </span>
                  ) : null}
                  <button className="modalClose" type="button" onClick={closeDeploymentDetails}>
                    Close
                  </button>
                </div>
              </div>

              {deploymentDetailsLoading ? (
                <div className="modalLoading">Loading deployment details…</div>
              ) : !selectedDeployment ? (
                <div className="modalLoading">No deployment selected.</div>
              ) : (
                <div className="modalBody">
                  <div className="processSummary">
                    <div className="processTile">
                      <div className="small">Project</div>
                      <div className="processValue">{selectedDeployment.project_name || "-"}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">ZIP File</div>
                      <div className="processValue">{selectedDeployment.zip_file_name || "-"}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">SHA-256</div>
                      <div className="processValue">{selectedDeployment.zip_sha256 || "-"}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">Stored File / Size</div>
                      <div className="processValue">{selectedDeployment.stored_file_name || "-"} • {formatBytes(selectedDeployment.file_size_bytes)}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">Created At</div>
                      <div className="processValue">{formatDate(selectedDeployment.created_at)}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">Deployment Time</div>
                      <div className="processValue">{formatDuration(deploymentElapsedSeconds)}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">Public URL / IP</div>
                      <div className="processValue">
                        {selectedDeployment.app_url || selectedDeployment.public_ip || "-"}
                      </div>
                    </div>
                    {selectedDeployment.owner_username && (
                      <div className="processTile">
                        <div className="small">Owner</div>
                        <div className="processValue">{selectedDeployment.owner_username}</div>
                      </div>
                    )}
                    <div className="processTile">
                      <div className="small">Instance Uptime</div>
                      <div className="processValue">{formatDuration(getLiveUptimeSeconds(selectedDeployment, uptimeNow))}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">Instance Started</div>
                      <div className="processValue">{formatDate(selectedDeployment.instance_started_at)}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">Instance Stopped</div>
                      <div className="processValue">{formatDate(selectedDeployment.instance_stopped_at)}</div>
                    </div>
                    <div className="processTile">
                      <div className="small">Instance Terminated</div>
                      <div className="processValue">{formatDate(selectedDeployment.instance_terminated_at)}</div>
                    </div>
                    {selectedDeployment.repo_full_name && (
                      <div className="processTile">
                        <div className="small">Repo</div>
                        <div className="processValue">{selectedDeployment.repo_full_name}</div>
                      </div>
                    )}
                  </div>

                  <DeploymentProgressTracker progress={deploymentProgress} />

                  <div className="processToolbar">
                    <div className="processIndicator">
                      <span className="processPulse" />
                      Runtime Controls
                    </div>
                    <div className="processToolbarActions">
                      {selectedDeployment?.instance_id &&
                        selectedDeployment?.status === "stopped" && (
                          <Button
                            variant="ghost"
                            onClick={() => startDeploymentInstance(selectedDeployment.id)}
                            disabled={instanceActionId === `start-${selectedDeployment.id}`}
                          >
                            {instanceActionId === `start-${selectedDeployment.id}` ? "Starting..." : "Start"}
                          </Button>
                        )}

                      {selectedDeployment?.instance_id &&
                        selectedDeployment?.status !== "stopped" &&
                        selectedDeployment?.status !== "starting" && (
                          <Button
                            variant="ghost"
                            onClick={() => stopDeploymentInstance(selectedDeployment.id)}
                            disabled={instanceActionId === `stop-${selectedDeployment.id}`}
                          >
                            {instanceActionId === `stop-${selectedDeployment.id}` ? "Stopping..." : "Stop"}
                          </Button>
                        )}
                      {user.role === "admin" &&
                        selectedDeployment?.instance_id &&
                        selectedDeployment?.status !== "terminated" && (
                          <Button
                            variant="ghost"
                            onClick={() => terminateDeploymentInstance(selectedDeployment.id)}
                            disabled={instanceActionId === `terminate-${selectedDeployment.id}`}
                          >
                            {instanceActionId === `terminate-${selectedDeployment.id}` ? "Terminating..." : "Terminate"}
                          </Button>
                        )}
                    </div>
                  </div>

                  <div className="logSection">
                    <button
                      type="button"
                      className="logToggle"
                      onClick={() => setDetailLogsOpen((current) => !current)}
                    >
                      <span>{deploymentProgress?.logSectionTitle || "View Detailed Logs"}</span>
                      <span className={cx("logToggleCaret", detailLogsOpen && "logToggleCaretOpen")}>⌄</span>
                    </button>

                    {detailLogsOpen && (
                      deploymentLogs.length === 0 ? (
                        <div className="modalEmpty">No logs available yet.</div>
                      ) : (
                        <div className="logTimeline">
                          {deploymentLogs.map((log, index) => (
                            <div
                              key={log.id}
                              className="logEntry"
                              style={{ animationDelay: `${index * 50}ms` }}
                            >
                              <div className="logRail">
                                <span className={cx("logDot", log.level === "error" && "logDotError")} />
                                {index !== deploymentLogs.length - 1 && <span className="logLine" />}
                              </div>
                              <div className="logContent">
                                <div className="logTop">
                                  <div className="logStage">
                                    {log.stage} <span className="logLevel">{log.level}</span>
                                  </div>
                                  <div className="logTime">{formatDate(log.created_at)}</div>
                                </div>
                                <div className="logMessage">{log.message}</div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
