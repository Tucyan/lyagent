import { useEffect, useState } from "react";

export interface QuotaDashboard {
  todayKey: string;
  globalSettings: {
    emergencyQaPaused: boolean;
    globalDailyQaLimit: number | null;
    globalDailyTokenLimit: number | null;
  };
  stats: {
    todayCount: number;
    todayTokens: number;
    yesterdayCount: number;
    yesterdayTokens: number;
    activeConcurrent: number;
  };
  coursePolicies: Array<{
    courseId: string;
    dailyQaLimit: number;
    totalQaLimit: number | null;
    perMinuteLimit: number;
    maxConcurrent: number;
  }>;
  studentUsage: Array<{
    userId: string;
    username: string;
    displayName: string;
    courseId: string;
    dailyUsed: number;
    totalUsed: number;
    totalTokens: number;
    overrideDailyLimit: number | null;
    overrideTotalLimit: number | null;
    overrideNote: string;
  }>;
}

export function QuotaPanel({
  quotaDash,
  globalDailyQa,
  globalDailyToken,
  setGlobalDailyQa,
  setGlobalDailyToken,
  handleToggleGlobalPause,
  handleSaveGlobalLimits,
  handleSaveCoursePolicy,
  courseName,
  onEditOverride,
}: {
  quotaDash: QuotaDashboard;
  globalDailyQa: string;
  globalDailyToken: string;
  setGlobalDailyQa(value: string): void;
  setGlobalDailyToken(value: string): void;
  handleToggleGlobalPause(): Promise<void>;
  handleSaveGlobalLimits(): Promise<void>;
  handleSaveCoursePolicy(id: string, daily: number, total: number | null, perMinute: number): Promise<void>;
  courseName(id: string): string;
  onEditOverride(row: QuotaDashboard["studentUsage"][number]): void;
}) {
  return (
    <div className="student-admin-grid">
      <div className="student-stat-row">
        <div className="student-stat-card">
          <span>今日答疑次数（昨日 {quotaDash.stats.yesterdayCount}）</span>
          <strong>{quotaDash.stats.todayCount}</strong>
        </div>
        <div className="student-stat-card">
          <span>今日消耗 Token</span>
          <strong>{quotaDash.stats.todayTokens.toLocaleString()}</strong>
        </div>
        <div className="student-stat-card">
          <span>当前进行中答疑</span>
          <strong>{quotaDash.stats.activeConcurrent}</strong>
        </div>
        <div className="student-stat-card">
          <span>全站答疑总开关</span>
          <button
            type="button"
            className={`st-btn st-btn-sm ${quotaDash.globalSettings.emergencyQaPaused ? "st-btn-primary" : "st-btn-danger"}`}
            onClick={() => void handleToggleGlobalPause()}
          >
            {quotaDash.globalSettings.emergencyQaPaused ? "已暂停 · 点击恢复" : "运行中 · 紧急暂停"}
          </button>
        </div>
      </div>

      <div className="st-card" style={{ display: "grid", gap: 12 }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>全站每日熔断保护（可选）</h3>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
          <div className="student-field" style={{ width: 220 }}>
            <label>全站每日总答疑次数上限（留空不限）</label>
            <input
              type="number"
              min={0}
              value={globalDailyQa}
              onChange={(e) => setGlobalDailyQa(e.target.value)}
              placeholder="不限"
            />
          </div>
          <div className="student-field" style={{ width: 240 }}>
            <label>全站每日总 Token 上限（留空不限）</label>
            <input
              type="number"
              min={0}
              value={globalDailyToken}
              onChange={(e) => setGlobalDailyToken(e.target.value)}
              placeholder="不限"
            />
          </div>
          <button type="button" className="st-btn st-btn-primary" onClick={() => void handleSaveGlobalLimits()}>
            保存全站阈值
          </button>
        </div>
      </div>

      <div className="st-card" style={{ padding: 0, overflow: "hidden" }}>
        <div style={{ padding: "14px 18px", borderBottom: "1px solid var(--border-subtle)" }}>
          <h3 style={{ margin: 0, fontSize: 16 }}>课程默认答疑配额</h3>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="student-table">
            <thead>
              <tr>
                <th>课程</th>
                <th>每人每日次数</th>
                <th>每人总次数</th>
                <th>每分钟上限</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {quotaDash.coursePolicies.map((p) => (
                <CourseQuotaRow
                  key={p.courseId}
                  name={courseName(p.courseId)}
                  policy={p}
                  onSave={(daily, total, perMin) => void handleSaveCoursePolicy(p.courseId, daily, total, perMin)}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="st-card" style={{ padding: 0, overflow: "hidden" }}>
        <div style={{ padding: "14px 18px", borderBottom: "1px solid var(--border-subtle)" }}>
          <h3 style={{ margin: 0, fontSize: 16 }}>学生答疑用量与个人额度调整</h3>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="student-table">
            <thead>
              <tr>
                <th>学号</th>
                <th>姓名</th>
                <th>课程</th>
                <th>今日已用</th>
                <th>累计已用</th>
                <th>Token 消耗</th>
                <th>个人覆写</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {quotaDash.studentUsage.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: "center", padding: 28, color: "var(--text-muted)" }}>
                    暂无已授权课程的学生用量记录
                  </td>
                </tr>
              ) : (
                quotaDash.studentUsage.map((row) => (
                  <tr key={`${row.userId}-${row.courseId}`}>
                    <td>{row.username}</td>
                    <td>{row.displayName}</td>
                    <td>{courseName(row.courseId)}</td>
                    <td>{row.dailyUsed}</td>
                    <td>{row.totalUsed}</td>
                    <td>{row.totalTokens.toLocaleString()}</td>
                    <td>
                      {row.overrideDailyLimit !== null || row.overrideTotalLimit !== null ? (
                        <span className="student-chip">
                          日:{row.overrideDailyLimit ?? "默认"} / 总:{row.overrideTotalLimit ?? "默认"}
                        </span>
                      ) : (
                        <span style={{ color: "var(--text-muted)" }}>课程默认</span>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="st-btn st-btn-sm"
                        onClick={() => {
                          onEditOverride(row);
                        }}
                      >
                        调整额度
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function CourseQuotaRow({
  name,
  policy,
  onSave,
}: {
  name: string;
  policy: QuotaDashboard["coursePolicies"][number];
  onSave: (daily: number, total: number | null, perMin: number) => void;
}) {
  const [daily, setDaily] = useState(String(policy.dailyQaLimit));
  const [total, setTotal] = useState(policy.totalQaLimit !== null ? String(policy.totalQaLimit) : "");
  const [perMin, setPerMin] = useState(String(policy.perMinuteLimit));

  useEffect(() => {
    setDaily(String(policy.dailyQaLimit));
    setTotal(policy.totalQaLimit !== null ? String(policy.totalQaLimit) : "");
    setPerMin(String(policy.perMinuteLimit));
  }, [policy.dailyQaLimit, policy.totalQaLimit, policy.perMinuteLimit]);

  return (
    <tr>
      <td>
        <strong>{name}</strong>
      </td>
      <td>
        <input
          className="student-input"
          type="number"
          min={0}
          value={daily}
          onChange={(e) => setDaily(e.target.value)}
          style={{ width: 84, padding: "6px 8px", fontSize: 13 }}
        />
      </td>
      <td>
        <input
          className="student-input"
          type="number"
          min={0}
          value={total}
          placeholder="不限"
          onChange={(e) => setTotal(e.target.value)}
          style={{ width: 96, padding: "6px 8px", fontSize: 13 }}
        />
      </td>
      <td>
        <input
          className="student-input"
          type="number"
          min={1}
          value={perMin}
          onChange={(e) => setPerMin(e.target.value)}
          style={{ width: 74, padding: "6px 8px", fontSize: 13 }}
        />
      </td>
      <td>
        <button
          type="button"
          className="st-btn st-btn-sm"
          onClick={() =>
            onSave(
              Math.max(0, Number.parseInt(daily || "0", 10)),
              total.trim() === "" ? null : Math.max(0, Number.parseInt(total, 10)),
              Math.max(1, Number.parseInt(perMin || "1", 10)),
            )
          }
        >
          保存
        </button>
      </td>
    </tr>
  );
}
