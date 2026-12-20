# Omni Agent — media engine scorecard

Generated 2026-12-20 07:54 UTC

## tts

| Engine | Grade | wer | mos | realTimeFactor | avgLatencyMs | failures | score_intelligibility | score_naturalness | score_audio_quality | score_natural_pace | score_speed |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Kokoro 82M (local) | **A (95.3)** | 0.0583 | 4.507 | 0.046 | 187 | 0 | 88.3 | 100 | 100 | 100 | 100 |
| XTTS-v2 (local) | **A (92.9)** | 0.0583 | 4.29 | 0.74 | 2965 | 0 | 88.3 | 99.6 | 100 | 83.3 | 90.4 |
| Chatterbox (local) | **B (88.9)** | 0.0583 | 4.505 | 1.5719999999999998 | 5864 | 0 | 88.3 | 100 | 100 | 100 | 57.1 |
| eSpeak NG (local) | **C (67.3)** | 0.0722 | 2.238 | 0.035 | 135 | 0 | 85.6 | 10.4 | 100 | 100 | 100 |

## voice-clone

| Engine | Grade | cloneMs | similarity | sameVoiceBaseline | otherVoiceBaseline | wer | mos | score_voice_similarity | score_intelligibility | score_naturalness | score_audio_quality |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Chatterbox → af_bella | **A (93.7)** | 41 | 0.9769 | 0.9789 | 0.8004 | 0.1165 | 4.407 | 98.9 | 76.7 | 100 | 100 |
| Chatterbox → am_michael | **B (87.5)** | 39 | 0.9692000000000001 | 0.9846 | 0.8509 | 0.1468 | 4.426 | 88.5 | 70.6 | 100 | 100 |
| XTTS-v2 → af_bella | **B (77)** | 39 | 0.9225 | 0.9789 | 0.8004 | 0.1165 | 3.958 | 68.4 | 76.7 | 85.1 | 100 |
| XTTS-v2 → am_michael | **C (64.3)** | 40 | 0.9103 | 0.9846 | 0.8509 | 0.1771 | 4.088 | 44.5 | 64.6 | 90.8 | 100 |

## image

| Engine | Grade | clipScore | avgMsPerImage | completed | score_prompt_match | score_distinctiveness | score_correct_format | score_speed |
|---|---|---|---|---|---|---|---|---|
| SD-Turbo (local, 512px) | **B (89.5)** | 33.2 | 1556 | 6/6 | 87.7 | 100 | 66.7 | 100 |
| SDXL-Turbo (local, 1024px) | **B (89)** | 33.6 | 11400 | 6/6 | 90.5 | 100 | 100 | 66.4 |

## image-to-3d

| Engine | Grade | avgMs | completed | avgTriangles | silhouetteIoU | coherence | score_shape_fidelity | score_coherence | score_valid_mesh | score_true_3d | score_detail | score_speed |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| TripoSR (local) | **A (94.2)** | 5682 | 3/3 | 87267 | 0.7759999999999999 | 1 | 83.6 | 100 | 100 | 100 | 98.2 | 100 |
| Built-in relief (2.5D) | **D (57)** | 311 | 3/3 | 102396 | 0.39 | 1 | 0 | 100 | 100 | 46.6 | 100 | 100 |
