<?php
/**
 * Server-side repair of Elementor element trees before they are saved.
 *
 * Runs for every PressAgent Elementor write, so the fixes apply no matter which
 * agent or client produced the JSON. Each rule fixes a mistake that renders
 * silently wrong in Elementor (no error, just a broken layout).
 */
defined( 'ABSPATH' ) || exit;

class PressAgent_Elementor_Normalizer {

	/** @var string[] Human-readable notes about repairs made during the last run. */
	private static $notes = array();

	/**
	 * @param array $elements Elementor elements array.
	 * @return array{elements: array, notes: string[]}
	 */
	public static function normalize( $elements ) {
		self::$notes = array();
		if ( ! is_array( $elements ) ) {
			return array( 'elements' => $elements, 'notes' => array() );
		}
		foreach ( $elements as &$el ) {
			self::walk( $el );
		}
		unset( $el );
		return array( 'elements' => $elements, 'notes' => array_values( array_unique( self::$notes ) ) );
	}

	private static function walk( &$el ) {
		if ( ! is_array( $el ) ) {
			return;
		}
		$settings = ( isset( $el['settings'] ) && is_array( $el['settings'] ) ) ? $el['settings'] : array();
		$is_container = isset( $el['elType'] ) && 'container' === $el['elType'];

		if ( $is_container ) {
			$settings = self::fix_container_width( $settings, $el['id'] ?? '' );
			$settings = self::fix_container_classes( $settings, $el['id'] ?? '' );
		}
		$settings = self::fix_transform_popovers( $settings, $el['id'] ?? '' );

		$el['settings'] = $settings;
		if ( ! empty( $el['elements'] ) && is_array( $el['elements'] ) ) {
			foreach ( $el['elements'] as &$child ) {
				self::walk( $child );
			}
			unset( $child );
		}
	}

	/**
	 * Elementor only applies a container's `width` when content_width is "full";
	 * on a boxed container the width is silently ignored and the child grows to 100%.
	 */
	private static function fix_container_width( $settings, $id ) {
		$has_width = false;
		foreach ( array( 'width', 'width_tablet', 'width_mobile', 'width_laptop', 'width_widescreen', 'width_mobile_extra', 'width_tablet_extra' ) as $key ) {
			if ( isset( $settings[ $key ] ) && is_array( $settings[ $key ] ) && isset( $settings[ $key ]['size'] ) && '' !== $settings[ $key ]['size'] ) {
				$has_width = true;
				break;
			}
		}
		$content_width = $settings['content_width'] ?? 'boxed';
		if ( $has_width && 'full' !== $content_width && empty( $settings['boxed_width'] ) ) {
			$settings['content_width'] = 'full';
			self::$notes[] = "Container {$id}: set content_width=\"full\" so its width setting takes effect.";
		}
		return $settings;
	}

	/** Containers read CSS classes from `css_classes`; widgets use `_css_classes`. */
	private static function fix_container_classes( $settings, $id ) {
		if ( ! empty( $settings['_css_classes'] ) ) {
			$existing = trim( (string) ( $settings['css_classes'] ?? '' ) );
			$merged   = trim( $existing . ' ' . $settings['_css_classes'] );
			$settings['css_classes'] = implode( ' ', array_unique( preg_split( '/\s+/', $merged ) ) );
			unset( $settings['_css_classes'] );
			self::$notes[] = "Container {$id}: moved _css_classes to css_classes (the key containers use).";
		}
		return $settings;
	}

	/**
	 * Transform values (translate/scale/rotate/skew) only render when their
	 * popover toggle is set to "transform". Missing toggles drop the effect silently.
	 */
	private static function fix_transform_popovers( $settings, $id ) {
		foreach ( array_keys( $settings ) as $key ) {
			if ( ! preg_match( '/^_transform_(rotate|translate|scale|skew)(?:[XYZ])?_effect(_hover)?(?:_[a-z_]+)?$/', $key, $m ) ) {
				continue;
			}
			$value = $settings[ $key ];
			if ( ! is_array( $value ) || ! isset( $value['size'] ) || '' === $value['size'] || null === $value['size'] ) {
				continue;
			}
			$popover = '_transform_' . $m[1] . '_popover' . ( $m[2] ?? '' );
			if ( empty( $settings[ $popover ] ) ) {
				$settings[ $popover ] = 'transform';
				self::$notes[] = "Element {$id}: enabled {$popover} so {$key} renders.";
			}
		}
		return $settings;
	}
}
