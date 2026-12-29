package com.family.kidmonitor

import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build

object InstalledAppsHelper {

    data class InstalledApp(
        val packageName: String,
        val appName: String,
        val isSystem: Boolean
    ) {
        fun toMap(): Map<String, Any> = mapOf(
            "packageName" to packageName,
            "appName" to appName,
            "isSystem" to isSystem
        )
    }

    /**
     * Collects installed apps (prioritizing user-installed & launchable apps)
     * excluding KidMonitor itself.
     */
    fun collectInstalledApps(context: Context): List<InstalledApp> {
        val pm = context.packageManager
        val launchablePackages = queryLaunchablePackages(pm)

        val apps = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getInstalledApplications(PackageManager.ApplicationInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getInstalledApplications(0)
            }
        } catch (_: Exception) {
            return emptyList()
        }

        return apps
            .filter { info ->
                if (info.packageName == context.packageName) return@filter false
                val isSystem = (info.flags and ApplicationInfo.FLAG_SYSTEM) != 0 &&
                    (info.flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) == 0
                // Keep all user-installed apps AND system apps that appear in the launcher (e.g., YouTube, Chrome)
                !isSystem || info.packageName in launchablePackages
            }
            .map { info ->
                val isSystem = (info.flags and ApplicationInfo.FLAG_SYSTEM) != 0 &&
                    (info.flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) == 0
                val label = try {
                    pm.getApplicationLabel(info).toString().ifBlank { info.packageName }
                } catch (_: Exception) {
                    info.packageName
                }
                InstalledApp(
                    packageName = info.packageName,
                    appName = label,
                    isSystem = isSystem
                )
            }
            .distinctBy { it.packageName }
            .sortedWith(compareBy<InstalledApp>({ it.isSystem }, { it.appName.lowercase() }))
    }

    private fun queryLaunchablePackages(pm: PackageManager): Set<String> {
        val intent = android.content.Intent(android.content.Intent.ACTION_MAIN).apply {
            addCategory(android.content.Intent.CATEGORY_LAUNCHER)
        }
        val resolveInfos = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(intent, 0)
            }
        } catch (_: Exception) {
            emptyList()
        }
        return resolveInfos.mapNotNull { it.activityInfo?.packageName }.toSet()
    }
}
