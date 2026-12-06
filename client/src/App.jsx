import { useState, useCallback, useRef, useEffect } from "react";
import { Upload, Camera, Cube, Package, Download, AlertCircle, CheckCircle, Loader2, RotateCcw } from "lucide-react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

const API = (() => {
  if (typeof window === "undefined") return "/api";
  return window.location.origin === "http://localhost:5173" || window.location.origin === "http://127.0.0.1:5173"
    ? "http://localhost:4000"
    : "/api";
})();

const LABEL_COLORS = {
  Furniture: "bg-blue-50 text-blue-700 border-blue-100",
  Lighting: "bg-purple-50 text-purple-700 border-purple-100",
  Specialty: "bg-emerald-50 text-emerald-700 border-emerald-100",
};

export default function App() {
  const [job, setJob] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [file, setFile] = useState(null);
  const canvasRef = useRef(null);

  const handleChange = useCallback((e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (!/^image\/(jpeg|png|webp)$/i.test(f.type)) {
      setError("Please upload a JPG, PNG, or WEBP image.");
      return;
    }
    setFile(f);
    setError(null);
    setJob(null);
  }, []);

  const handleUpload = async (e) => {
    e.preventDefault();
    if (!file) return;
    setLoading(true);
    setError(null);
    const fd = new FormData();
    fd.append("image", file);
    try {
      const r = await fetch(`${API}/api/upload`, { method: "POST", body: fd });
      if (!r.ok) throw new Error((await r.json()).error || "Upload failed");
      const data = await r.json();
      setJob(data);
    } catch (err) {
      setError(err.message || "Upload failed");
    } finally {
      setLoading(false);
    }
  };

  const handleDownload = async () => {
    if (!job) return;
    try {
      const r = await fetch(`${API}/api/download/${job.id}`);
      if (!r.ok) throw new Error("Download failed");
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = job.rfaName || "product_family.rfa";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message || "Download failed");
    }
  };

  // ---- three.js 3D preview ----
  useEffect(() => {
    if (!job) return;
    const { width, depth, height } = job.analysis;
    const container = canvasRef.current;
    if (!container) return;

    // Convert mm -> arbitrary three.js units (1 mm = 0.01 unit)
    const mm = 0.01;
    const w = width * mm, d = depth * mm, h = height * mm;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0f172a);

    const ambient = new THREE.AmbientLight(0xffffff, 0.6);
    scene.add(ambient);
    const dir = new THREE.DirectionalLight(0xffffff, 0.8);
    dir.position.set(5, 10, 7);
    scene.add(dir);

    const camera = new THREE.PerspectiveCamera(45, container.clientWidth / container.clientHeight, 0.1, 100);
    camera.position.set(w * 1.6, h * 1.1, d * 1.6);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;

    // Box geometry representing the family
    const geometry = new THREE.BoxGeometry(w, h, d);
    const material = new THREE.MeshStandardMaterial({ color: 0x4f8cff, roughness: 0.45, metalness: 0.15 });
    const mesh = new THREE.Mesh(geometry, material);
    scene.add(mesh);

    // Wireframe edges + dims annotation via axis helper
    const edges = new THREE.EdgesGeometry(geometry);
    const line = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35 }));
    scene.add(line);
    scene.add(new THREE.AxesHelper(Math.max(w, d, h) * 1.2));

    // Floor grid
    const grid = new THREE.GridHelper(2, 40, 0x334155, 0x1e293b);
    scene.add(grid);

    function animate() {
      requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    }
    animate();

    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      controls.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      container.innerHTML = "";
    };

    function onResize() {
      camera.aspect = container.clientWidth / container.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(container.clientWidth, container.clientHeight);
    }
  }, [job]);

  const chip = (label, value) => (
    <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm">
      <span className="font-semibold text-slate-500">{label}</span>
      <span className="font-mono text-slate-800">{value}</span>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <nav className="border-b bg-white/80 backdrop-blur sticky top-0 z-20">
        <div className="max-w-6xl mx-auto px-6 py-3 flex items-center gap-3">
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-indigo-600 text-white font-bold">
            <Package size={20} />
            FAMMAKE
          </div>
          <span className="text-xs text-slate-500 uppercase tracking-wider font-semibold">Photo → 3D → Revit family</span>
        </div>
      </nav>

      <main className="max-w-6xl mx-auto px-6 py-10 space-y-10">
        {/* Upload card */}
        <section className="rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
          <div className="flex flex-col md:flex-row md:items-center gap-6">
            <div className="flex-1">
              <h2 className="text-2xl font-bold tracking-tight">Upload a product photo</h2>
              <p className="mt-2 text-slate-600">
                Chair, table, light, panel — anything. We identify the object, estimate its size and materials,
                build a 3D model, and prepare a Revit family preview for download.
              </p>
              {error && (
                <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800 flex items-center gap-2">
                  <AlertCircle size={18} /> {error}
                </div>
              )}
            </div>
            <form onSubmit={handleUpload} className="flex flex-col gap-4 w-full md:w-96">
              <label className="relative block cursor-pointer">
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  onChange={handleChange}
                  className="sr-only"
                />
                <div className="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-300 bg-slate-50 p-8 hover:border-indigo-500 hover:bg-indigo-50 transition">
                  <Upload className="mb-2 text-slate-400" size={32} />
                  {file ? (
                    <span className="text-sm font-medium text-indigo-600">{file.name}</span>
                  ) : (
                    <span className="text-sm text-slate-600">Choose image</span>
                  )}
                </div>
              </label>
              <button
                type="submit"
                disabled={!file || loading}
                className="w-full py-3 rounded-xl bg-indigo-600 text-white font-semibold disabled:opacity-50 disabled:cursor-not-allowed hover:bg-indigo-700 transition flex items-center justify-center gap-2"
              >
                {loading ? (<Loader2 className="animate-spin" size={18} />) : ("Generate family")} &nbsp;
                <RotateCcw size={16} />
              </button>
            </form>
          </div>
        </section>

        {/* Results card */}
        {job && (
          <section className="rounded-2xl border border-slate-200 bg-white p-8 shadow-sm grid lg:grid-cols-12 gap-8">
            {/* Left: AI findings */}
            <div className="lg:col-span-5 space-y-4">
              <h3 className="text-lg font-bold flex items-center gap-2">
                <Camera size={20} /> Identified object
              </h3>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-5 space-y-3">
                <div className={`flex items-center gap-2 px-2 py-1 rounded text-xs font-bold uppercase ${LABEL_COLORS[job.analysis.category] || LABEL_COLORS.Furniture}`}>
                  {job.analysis.category}
                </div>
                <div className="text-xl font-bold">{job.analysis.name}</div>
                <div className="flex items-center gap-2 text-sm text-slate-600">
                  <span className="w-3 h-3 rounded-full" style={{ backgroundColor: `rgb(${job.analysis.dominantColor.r},${job.analysis.dominantColor.g},${job.analysis.dominantColor.b})` }} />
                  Material: {job.analysis.material}
                </div>
                <div className="border-t pt-3 space-y-2">
                  {chip("Width", `${job.analysis.width} mm`)}
                  {chip("Depth", `${job.analysis.depth} mm`)}
                  {chip("Height", `${job.analysis.height} mm`)}
                </div>
                <p className="text-xs text-slate-500 mt-2">Estimated from the photo. Adjust before building.</p>
              </div>
              <button
                onClick={handleDownload}
                className="w-full py-3 rounded-xl bg-slate-900 text-white font-semibold flex items-center justify-center gap-2 hover:bg-slate-800 transition"
              >
                <Download size={18} /> Download .rfa
              </button>
              <p className="text-xs text-slate-400">MVP preview file — real loadable .rfa via Revit API / Forge.</p>
            </div>

            {/* Right: 3D preview */}
            <div className="lg:col-span-7 rounded-2xl border border-slate-200 bg-slate-900 p-4 relative overflow-hidden">
              <div className="absolute inset-0 flex items-center justify-center text-slate-500 text-sm">
                3D preview — estimated dimensions
              </div>
              <div ref={canvasRef} className="w-full h-[420px] rounded-lg border border-slate-700 bg-[#0b1120] relative" />
              <div className="absolute bottom-4 left-4 text-xs text-slate-400 font-mono">
                {job.analysis.width} × {job.analysis.depth} × {job.analysis.height} mm
              </div>
            </div>
          </section>
        )}

        {/* Empty state hint */}
        {!job && !error && (
          <section className="grid md:grid-cols-3 gap-6">
            {[1, 2, 3].map((i) => (
              <div key={i} className="rounded-2xl border border-slate-200 bg-white p-6">
                <div className="w-10 h-10 rounded-lg bg-indigo-100 flex items-center justify-center text-indigo-600 mb-3">
                  {i === 1 ? <Upload size={22} /> : i === 2 ? <Cube size={22} /> : <Download size={22} />}
                </div>
                <h4 className="font-bold">{i === 1 ? "Upload" : i === 2 ? "Model" : "Download"}</h4>
                <p className="mt-1 text-sm text-slate-600">{i === 1 ? "Product photo" : i === 2 ? "3D preview" : "Revit family (.rfa)"}</p>
              </div>
            ))}
          </section>
        )}
      </main>
    </div>
  );
}
