plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// ISS-262-01 검증용 일회성 탐침 앱. 나비 리모컨과 다른 앱 id라 같이 깔린다. 네트워크 권한이 없어 아무것도 밖으로 보내지 않는다.
android {
    namespace = "com.beautifulvoice.rcsprobe"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.beautifulvoice.rcsprobe"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}
