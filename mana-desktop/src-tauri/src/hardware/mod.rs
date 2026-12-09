use serde::{Deserialize, Serialize};
use sysinfo::System;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum InferenceBackend {
    Cuda,
    Metal,
    Rocm,
    Vulkan,
    Cpu,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuDeviceInfo {
    pub name: String,
    pub vendor: String,
    pub vram_total_mb: Option<u64>,
    pub vram_free_mb: Option<u64>,
    pub unified_memory: bool,
    pub driver: Option<String>,
    pub supported_backends: Vec<InferenceBackend>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareProfile {
    pub os: String,
    pub arch: String,
    pub cpu_brand: String,
    pub cpu_cores: usize,
    pub ram_total_mb: u64,
    pub ram_free_mb: u64,
    pub gpus: Vec<GpuDeviceInfo>,
    pub recommended_backend: InferenceBackend,
    pub available_backends: Vec<InferenceBackend>,
    pub recommended_gpu_layers: i32,
    pub recommended_model_tier: String,
    pub diagnostics: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCompatibility {
    pub file_size_mb: u64,
    pub estimated_vram_mb: u64,
    pub fits_accelerator: bool,
    pub recommended_ngl: i32,
    pub warning: Option<String>,
}

pub fn detect_hardware_profile() -> HardwareProfile {
    let mut sys = System::new_all();
    sys.refresh_memory();
    sys.refresh_cpu_all();

    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();
    let cpu_brand = sys
        .cpus()
        .first()
        .map(|c| c.brand().trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{arch} CPU"));
    let cpu_cores = sys.cpus().len().max(1);
    let ram_total_mb = sys.total_memory() / (1024 * 1024);
    let ram_free_mb = sys.available_memory() / (1024 * 1024);

    let mut gpus = Vec::new();
    let mut diagnostics = Vec::new();

    if let Some(nv) = probe_nvidia() {
        gpus.extend(nv);
    }
    if os == "macos" {
        if let Some(apple_gpu) = probe_apple_silicon_or_metal(&arch, ram_total_mb, ram_free_mb) {
            gpus.push(apple_gpu);
        }
    }
    if let Some(amd) = probe_amd_rocm() {
        gpus.extend(amd);
    }
    if gpus.is_empty() && os == "windows" {
        if let Some(win_gpus) = probe_windows_wmi_gpus() {
            gpus.extend(win_gpus);
        }
    }
    if gpus.is_empty() && os == "linux" {
        if let Some(lin_gpus) = probe_linux_drm_gpus() {
            gpus.extend(lin_gpus);
        }
    }

    let (recommended_backend, available_backends, recommended_gpu_layers, recommended_model_tier) =
        select_backend_and_tier(&os, &gpus, ram_total_mb, &mut diagnostics);

    HardwareProfile {
        os,
        arch,
        cpu_brand,
        cpu_cores,
        ram_total_mb,
        ram_free_mb,
        gpus,
        recommended_backend,
        available_backends,
        recommended_gpu_layers,
        recommended_model_tier,
        diagnostics,
    }
}

pub fn select_backend_and_tier(
    os: &str,
    gpus: &[GpuDeviceInfo],
    ram_total_mb: u64,
    diagnostics: &mut Vec<String>,
) -> (InferenceBackend, Vec<InferenceBackend>, i32, String) {
    let mut available = Vec::new();
    let mut best_vram_mb = 0u64;

    for gpu in gpus {
        for b in &gpu.supported_backends {
            if !available.contains(b) {
                available.push(b.clone());
            }
        }
        if let Some(v) = gpu.vram_total_mb {
            best_vram_mb = best_vram_mb.max(v);
        }
    }
    if !available.contains(&InferenceBackend::Cpu) {
        available.push(InferenceBackend::Cpu);
    }

    let recommended = if available.contains(&InferenceBackend::Cuda) {
        InferenceBackend::Cuda
    } else if os == "macos" && available.contains(&InferenceBackend::Metal) {
        InferenceBackend::Metal
    } else if available.contains(&InferenceBackend::Rocm) {
        InferenceBackend::Rocm
    } else if available.contains(&InferenceBackend::Vulkan) {
        InferenceBackend::Vulkan
    } else {
        diagnostics.push("No supported GPU accelerator detected; falling back to universal CPU inference.".to_string());
        InferenceBackend::Cpu
    };

    let effective_mb = if recommended == InferenceBackend::Cpu {
        ram_total_mb / 2
    } else if best_vram_mb > 0 {
        best_vram_mb
    } else {
        ram_total_mb / 2
    };

    let (ngl, tier) = match recommended {
        InferenceBackend::Metal if gpus.iter().any(|gpu| gpu.unified_memory) => {
            (99, "Qwen3 4B Q4_K_M · 8K context".to_string())
        }
        InferenceBackend::Cpu => {
            if ram_total_mb >= 16_000 {
                (0, "Qwen3-4B-Q4_K_M (CPU)".to_string())
            } else {
                (0, "Qwen3-1.7B-Q8_0 (CPU Fast)".to_string())
            }
        }
        _ => {
            if effective_mb >= 14_000 {
                (99, "Qwen3.5-9B / Qwen2.5-Coder-14B (Full GPU)".to_string())
            } else if effective_mb >= 7_500 {
                (99, "Qwen3-4B / Qwen3-8B Q4_K_M (GPU)".to_string())
            } else if effective_mb >= 4_000 {
                (24, "Qwen3-1.7B / Qwen3-4B (Hybrid Offload)".to_string())
            } else {
                diagnostics.push("GPU memory under 4 GB; partial offload or CPU fallback recommended.".to_string());
                (12, "Qwen3-1.7B-Q8_0 (Low VRAM)".to_string())
            }
        }
    };

    (recommended, available, ngl, tier)
}

pub fn check_model_compatibility(file_size_bytes: u64, profile: &HardwareProfile) -> ModelCompatibility {
    let file_size_mb = file_size_bytes / (1024 * 1024);
    let estimated_vram_mb = ((file_size_mb as f64) * 1.2).round() as u64;
    let best_free_mb = profile
        .gpus
        .iter()
        .filter_map(|g| g.vram_free_mb.or(g.vram_total_mb))
        .max()
        .unwrap_or(0);

    if profile.recommended_backend == InferenceBackend::Cpu || best_free_mb == 0 {
        let fits_ram = profile.ram_free_mb >= estimated_vram_mb;
        return ModelCompatibility {
            file_size_mb,
            estimated_vram_mb,
            fits_accelerator: false,
            recommended_ngl: 0,
            warning: if fits_ram {
                None
            } else {
                Some(format!(
                    "Model needs ~{estimated_vram_mb} MB RAM, only {} MB currently available.",
                    profile.ram_free_mb
                ))
            },
        };
    }

    if best_free_mb >= estimated_vram_mb {
        ModelCompatibility {
            file_size_mb,
            estimated_vram_mb,
            fits_accelerator: true,
            recommended_ngl: 99,
            warning: None,
        }
    } else {
        let ratio = (best_free_mb as f64 / estimated_vram_mb.max(1) as f64).clamp(0.0, 1.0);
        let ngl = ((ratio * 40.0).floor() as i32).max(0);
        ModelCompatibility {
            file_size_mb,
            estimated_vram_mb,
            fits_accelerator: false,
            recommended_ngl: ngl,
            warning: Some(format!(
                "Model needs ~{estimated_vram_mb} MB VRAM; {} MB available. Partial GPU offload (-ngl {ngl}) recommended.",
                best_free_mb
            )),
        }
    }
}

fn probe_nvidia() -> Option<Vec<GpuDeviceInfo>> {
    let mut cmd = std::process::Command::new("nvidia-smi");
    cmd.args([
        "--query-gpu=name,memory.total,memory.free,driver_version",
        "--format=csv,noheader,nounits",
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut list = Vec::new();
    for line in text.lines() {
        let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
        if parts.len() >= 4 {
            list.push(GpuDeviceInfo {
                name: parts[0].to_string(),
                vendor: "NVIDIA".to_string(),
                vram_total_mb: parts[1].parse::<u64>().ok(),
                vram_free_mb: parts[2].parse::<u64>().ok(),
                unified_memory: false,
                driver: Some(parts[3].to_string()),
                supported_backends: vec![InferenceBackend::Cuda, InferenceBackend::Vulkan, InferenceBackend::Cpu],
            });
        }
    }
    if list.is_empty() { None } else { Some(list) }
}

fn probe_apple_silicon_or_metal(arch: &str, ram_total_mb: u64, ram_free_mb: u64) -> Option<GpuDeviceInfo> {
    let is_arm = arch == "aarch64";
    // Apple Silicon shares unified memory; reserve ~25% for macOS compositor/system.
    let usable_vram = if is_arm { (ram_total_mb * 3) / 4 } else { ram_total_mb / 2 };
    Some(GpuDeviceInfo {
        name: if is_arm {
            "Apple Silicon Integrated GPU (Metal)".to_string()
        } else {
            "macOS Metal GPU".to_string()
        },
        vendor: "Apple".to_string(),
        vram_total_mb: Some(usable_vram),
        vram_free_mb: Some(ram_free_mb.min(usable_vram)),
        unified_memory: is_arm,
        driver: Some("Metal".to_string()),
        supported_backends: vec![InferenceBackend::Metal, InferenceBackend::Cpu],
    })
}

fn probe_amd_rocm() -> Option<Vec<GpuDeviceInfo>> {
    let mut cmd = std::process::Command::new("rocm-smi");
    cmd.args(["--showproductname", "--showmeminfo", "vram"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(vec![GpuDeviceInfo {
        name: "AMD Radeon / Instinct GPU (ROCm)".to_string(),
        vendor: "AMD".to_string(),
        vram_total_mb: None,
        vram_free_mb: None,
        unified_memory: false,
        driver: Some("ROCm/HIP".to_string()),
        supported_backends: vec![InferenceBackend::Rocm, InferenceBackend::Vulkan, InferenceBackend::Cpu],
    }])
}

#[cfg(windows)]
fn probe_windows_wmi_gpus() -> Option<Vec<GpuDeviceInfo>> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress",
        ])
        .creation_flags(0x08000000)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let val: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let arr = match val {
        serde_json::Value::Array(a) => a,
        obj @ serde_json::Value::Object(_) => vec![obj],
        _ => return None,
    };
    let mut list = Vec::new();
    for item in arr {
        let name = item.get("Name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if name.is_empty() || name.contains("Basic Display") {
            continue;
        }
        let lower = name.to_lowercase();
        let vendor = if lower.contains("amd") || lower.contains("radeon") {
            "AMD"
        } else if lower.contains("intel") {
            "Intel"
        } else if lower.contains("nvidia") {
            "NVIDIA"
        } else {
            "Other"
        };
        let vram_mb = item
            .get("AdapterRAM")
            .and_then(|v| v.as_u64())
            .map(|b| b / (1024 * 1024))
            .filter(|&mb| mb > 0);
        let mut backends = vec![InferenceBackend::Vulkan, InferenceBackend::Cpu];
        if vendor == "NVIDIA" {
            backends.insert(0, InferenceBackend::Cuda);
        }
        list.push(GpuDeviceInfo {
            name,
            vendor: vendor.to_string(),
            vram_total_mb: vram_mb,
            vram_free_mb: vram_mb,
            unified_memory: vendor == "Intel",
            driver: None,
            supported_backends: backends,
        });
    }
    if list.is_empty() { None } else { Some(list) }
}

#[cfg(not(windows))]
fn probe_windows_wmi_gpus() -> Option<Vec<GpuDeviceInfo>> {
    None
}

#[cfg(target_os = "linux")]
fn probe_linux_drm_gpus() -> Option<Vec<GpuDeviceInfo>> {
    let entries = std::fs::read_dir("/sys/class/drm").ok()?;
    let mut list = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("card") || name.contains('-') {
            continue;
        }
        let vendor_path = entry.path().join("device/vendor");
        let vendor_hex = std::fs::read_to_string(vendor_path).unwrap_or_default();
        let v = vendor_hex.trim().to_lowercase();
        let (vendor, gpu_name, backends) = if v == "0x10de" {
            ("NVIDIA", "NVIDIA GPU", vec![InferenceBackend::Cuda, InferenceBackend::Vulkan, InferenceBackend::Cpu])
        } else if v == "0x1002" {
            ("AMD", "AMD Radeon GPU", vec![InferenceBackend::Vulkan, InferenceBackend::Cpu])
        } else if v == "0x8086" {
            ("Intel", "Intel GPU", vec![InferenceBackend::Vulkan, InferenceBackend::Cpu])
        } else {
            continue;
        };
        let vram_mb = std::fs::read_to_string(entry.path().join("device/mem_info_vram_total"))
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .map(|b| b / (1024 * 1024));
        list.push(GpuDeviceInfo {
            name: gpu_name.to_string(),
            vendor: vendor.to_string(),
            vram_total_mb: vram_mb,
            vram_free_mb: vram_mb,
            unified_memory: vendor == "Intel",
            driver: None,
            supported_backends: backends,
        });
    }
    if list.is_empty() { None } else { Some(list) }
}

#[cfg(not(target_os = "linux"))]
fn probe_linux_drm_gpus() -> Option<Vec<GpuDeviceInfo>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apple_silicon_selects_metal_and_unified_memory() {
        let gpu = probe_apple_silicon_or_metal("aarch64", 32_768, 24_000).unwrap();
        assert!(gpu.unified_memory);
        assert_eq!(gpu.vram_total_mb, Some(24_576));
        let mut diag = Vec::new();
        let (backend, _, ngl, _) = select_backend_and_tier("macos", &[gpu], 32_768, &mut diag);
        assert_eq!(backend, InferenceBackend::Metal);
        assert_eq!(ngl, 99);
    }

    #[test]
    fn cpu_fallback_works_when_no_gpu_present() {
        let mut diag = Vec::new();
        let (backend, avail, ngl, tier) = select_backend_and_tier("linux", &[], 16_384, &mut diag);
        assert_eq!(backend, InferenceBackend::Cpu);
        assert_eq!(avail, vec![InferenceBackend::Cpu]);
        assert_eq!(ngl, 0);
        assert!(tier.contains("CPU"));
        assert!(!diag.is_empty());
    }

    #[test]
    fn amd_vulkan_selected_when_no_cuda() {
        let gpu = GpuDeviceInfo {
            name: "AMD Radeon RX 7900 XTX".to_string(),
            vendor: "AMD".to_string(),
            vram_total_mb: Some(24_576),
            vram_free_mb: Some(20_000),
            unified_memory: false,
            driver: None,
            supported_backends: vec![InferenceBackend::Vulkan, InferenceBackend::Cpu],
        };
        let mut diag = Vec::new();
        let (backend, _, ngl, _) = select_backend_and_tier("windows", &[gpu], 32_768, &mut diag);
        assert_eq!(backend, InferenceBackend::Vulkan);
        assert_eq!(ngl, 99);
    }
}
