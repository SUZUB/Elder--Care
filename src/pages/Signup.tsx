import { FormEvent, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { UserRound, Stethoscope, Users } from "lucide-react";

const API_BASE_URL = "http://localhost:3001";

type Role = "elder" | "caretaker" | "doctor";

const ROLES: { value: Role; label: string; desc: string; icon: React.ReactNode }[] = [
  {
    value: "elder",
    label: "Patient / Elder",
    desc: "I am the person being monitored",
    icon: <UserRound className="h-5 w-5" />,
  },
  {
    value: "caretaker",
    label: "Family Caretaker",
    desc: "I look after a family member",
    icon: <Users className="h-5 w-5" />,
  },
  {
    value: "doctor",
    label: "Doctor",
    desc: "I am a medical professional",
    icon: <Stethoscope className="h-5 w-5" />,
  },
];

const Signup = () => {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<Role>("elder");
  const [elderEmail, setElderEmail] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");

    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }

    setLoading(true);

    try {
      // 1. Create account
      const response = await fetch(`${API_BASE_URL}/api/auth/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, password, role }),
      });

      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Sign up failed.");

      localStorage.setItem("authToken", data.token);
      localStorage.setItem("authUserName", data.user.name);
      localStorage.setItem("authUserId", String(data.user.id));
      localStorage.setItem("authUserRole", role);

      // 2. If caretaker/doctor, link to elder by email
      if ((role === "caretaker" || role === "doctor") && elderEmail.trim()) {
        try {
          const linkRes = await fetch(`${API_BASE_URL}/api/caretaker/link-by-email`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + data.token },
            body: JSON.stringify({ elder_email: elderEmail.trim(), role }),
          });
          const linkData = await linkRes.json();
          if (linkData.elder_id) {
            localStorage.setItem("linkedElderId", String(linkData.elder_id));
          }
        } catch { /* non-blocking — can link later */ }
        navigate("/dashboard/caretaker");
      } else {
        // Elder — init their ML model
        fetch(`${API_BASE_URL}/api/user/created`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: data.user.id }),
        }).catch(() => {});
        navigate("/dashboard");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to sign up.";
      setError(message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4 py-8 text-foreground">
      <div className="w-full max-w-md rounded-3xl border border-border bg-card p-8 shadow-xl">
        <p className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
          Guardian Companion
        </p>
        <h1 className="mb-6 text-3xl font-heading font-extrabold">Create Account</h1>

        <form className="space-y-4" onSubmit={handleSubmit}>
          {/* Role selection */}
          <div>
            <label className="mb-2 block text-sm font-semibold">I am a...</label>
            <div className="grid grid-cols-3 gap-2">
              {ROLES.map((r) => (
                <button
                  key={r.value}
                  type="button"
                  onClick={() => setRole(r.value)}
                  className={`flex flex-col items-center gap-1.5 rounded-xl border p-3 text-center text-xs font-semibold transition-all ${
                    role === r.value
                      ? "border-primary bg-primary/15 text-primary"
                      : "border-border bg-background text-muted-foreground hover:border-primary/50"
                  }`}
                >
                  {r.icon}
                  <span>{r.label}</span>
                </button>
              ))}
            </div>
            <p className="mt-1.5 text-xs text-muted-foreground">
              {ROLES.find((r) => r.value === role)?.desc}
            </p>
          </div>

          <div>
            <label htmlFor="name" className="mb-2 block text-sm font-semibold">Full Name</label>
            <input
              id="name" type="text" value={name}
              onChange={(e) => setName(e.target.value)} required
              className="w-full rounded-xl border border-border bg-background px-4 py-3 focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          <div>
            <label htmlFor="email" className="mb-2 block text-sm font-semibold">Email</label>
            <input
              id="email" type="email" value={email}
              onChange={(e) => setEmail(e.target.value)} required
              className="w-full rounded-xl border border-border bg-background px-4 py-3 focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          <div>
            <label htmlFor="password" className="mb-2 block text-sm font-semibold">Password</label>
            <input
              id="password" type="password" value={password}
              onChange={(e) => setPassword(e.target.value)} required
              className="w-full rounded-xl border border-border bg-background px-4 py-3 focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          {/* Elder email — only for caretaker/doctor */}
          {(role === "caretaker" || role === "doctor") && (
            <div>
              <label htmlFor="elderEmail" className="mb-2 block text-sm font-semibold">
                Patient's Email <span className="text-muted-foreground font-normal">(to link accounts)</span>
              </label>
              <input
                id="elderEmail" type="email" value={elderEmail}
                onChange={(e) => setElderEmail(e.target.value)}
                placeholder="patient@example.com"
                className="w-full rounded-xl border border-border bg-background px-4 py-3 focus:outline-none focus:ring-2 focus:ring-primary"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                The patient must already have an account. You can also link later from Settings.
              </p>
            </div>
          )}

          {error && (
            <p className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">{error}</p>
          )}

          <button
            type="submit" disabled={loading}
            className="w-full rounded-xl bg-primary px-4 py-3 font-semibold text-primary-foreground disabled:opacity-70"
          >
            {loading ? "Creating account..." : "Create Account"}
          </button>
        </form>

        <p className="mt-5 text-sm text-muted-foreground">
          Already have an account?{" "}
          <Link className="font-semibold text-primary hover:underline" to="/login">
            Log in
          </Link>
        </p>
      </div>
    </div>
  );
};

export default Signup;
